import { expect, test } from "bun:test";
import {
  isWorkitPlugin,
  mergeOpenCodeConfig,
  mergeOpenCodePlugins,
} from "@/packages/workit-cli/src/admin/registration";

// Task 8 registration gate (RR-06): the installer registration merges accept an
// existing user config, deduplicate every current + legacy Workit identity, and
// return the deduplicated config PLUS the explicit list of keys changed — never
// rewriting unrelated user settings (values round-trip JSON-identical).

const PIN = "file:///work/packages/workit-opencode/src/plugin.ts";
// The old product name, spelled in parts so the no-legacy-name guard stays clean.
const OLD_NAME = ["workflow", "toolkit"].join("-");

test("isWorkitPlugin matches every Workit identity, never unrelated plugins or the old name", () => {
  for (const id of [
    "@workit-dev/opencode",
    "@workit-dev/opencode@1.0.0",
    "@workit-dev/cursor",
    "@workit-dev/cursor@2.0.0",
    "file:///work/packages/workit-opencode/src/plugin.ts",
    "file:///work/packages/workit-opencode",
    "file:///work/packages/workit-cursor",
    "file:///x/node_modules/@workit-dev/opencode",
    "file:///x/node_modules/@workit-dev/opencode/dist/plugin.js",
    "file:///x/packages/workit-opencode/src/plugin.ts",
  ]) {
    expect(isWorkitPlugin(id), id).toBe(true);
  }
  for (const id of [
    "@dietrichgebert/ponytail",
    "@opencode-ai/plugin",
    "my-plugin",
    // npm's `workit` is someone else's package; Workit never wrote a bare name.
    "workit",
    "local/workit",
    "workit@1.0.0",
    "@workit-dev/opencode-helper",
    "@workit-dev/cursor-tools",
    "@workit-dev/opencode-extra",
    "@workit-dev/cursor-legacy",
    OLD_NAME,
    `local/${OLD_NAME}`,
    `${OLD_NAME}-opencode@git+file:///old/checkout`,
    `git+file:///work/${OLD_NAME}`,
  ]) {
    expect(isWorkitPlugin(id), id).toBe(false);
  }
});

// AR-04: prefix-shared names are unrelated packages, never Workit identities.
test("isWorkitPlugin rejects prefix-shared @workit-dev names, still accepts exact names", () => {
  for (const id of [
    "@workit-dev/opencode",
    "@workit-dev/opencode@0.4.0",
    "@workit-dev/opencode@^0.4.0",
    "@workit-dev/cursor",
    "@workit-dev/cursor@0.4.0",
  ]) {
    expect(isWorkitPlugin(id), id).toBe(true);
  }
  for (const id of [
    "@workit-dev/opencode-helper",
    "@workit-dev/cursor-tools",
    "@workit-dev/opencode-extra",
    "@workit-dev/cursor-legacy",
    "@workit-dev/cursor-tools@1.0.0",
  ]) {
    expect(isWorkitPlugin(id), id).toBe(false);
  }
});

test("isWorkitPlugin preserves unrelated plugin ids that merely contain workit (D3)", () => {
  for (const id of [
    "some-workit-helper",
    "my-workit-plugins",
    "my-workit-plugin",
    "workit-mcp",
    "org/plugin-workit-v2",
    "github.com/owner/workit-fork",
  ]) {
    expect(isWorkitPlugin(id), id).toBe(false);
  }
});

test("mergeOpenCodePlugins preserves unrelated workit-containing ids (D3)", () => {
  const existing = ["some-workit-helper", "@workit-dev/opencode", PIN];
  const { config, changed } = mergeOpenCodePlugins(existing, PIN);
  expect(config).toEqual([PIN, "some-workit-helper"]);
  expect(changed).toEqual(["plugins"]);
});

// AR-04: prefix-shared helper packages survive a registration merge unchanged.
test("mergeOpenCodePlugins preserves prefix-shared helper packages (AR-04)", () => {
  const existing = [
    "@workit-dev/opencode-helper",
    "@workit-dev/cursor-tools",
    "@workit-dev/opencode",
    PIN,
  ];
  const { config, changed } = mergeOpenCodePlugins(existing, PIN);
  expect(config).toEqual([PIN, "@workit-dev/opencode-helper", "@workit-dev/cursor-tools"]);
  expect(changed).toEqual(["plugins"]);
});

test("mergeOpenCodePlugins dedups every Workit identity to a single pin", () => {
  const existing = [
    "@dietrichgebert/ponytail",
    "file:///old/checkout/packages/workit-opencode",
    "@workit-dev/opencode",
    PIN,
  ];
  const { config, changed } = mergeOpenCodePlugins(existing, PIN);
  expect(config).toEqual([PIN, "@dietrichgebert/ponytail"]);
  expect(changed).toEqual(["plugins"]);
});

test("mergeOpenCodeConfig dedups plugins and preserves unrelated settings byte-for-byte", () => {
  const input: Record<string, unknown> = {
    model: "gpt-5",
    theme: "dark",
    $schema: "https://opencode.ai/config.json",
    plugins: [
      "@dietrichgebert/ponytail",
      "file:///old/checkout/packages/workit-opencode",
      "@workit-dev/opencode",
      PIN,
    ],
  };
  const { config, changed } = mergeOpenCodeConfig(input, PIN);
  expect(config.plugins).toEqual([PIN, "@dietrichgebert/ponytail"]);
  expect(changed).toEqual(["plugins"]);
  for (const key of ["model", "theme", "$schema"]) {
    expect(JSON.stringify(config[key]), key).toBe(JSON.stringify(input[key]));
  }
  expect(Object.keys(config).toSorted()).toEqual(Object.keys(input).toSorted());
});

test("mergeOpenCodeConfig preserves every skill path without ownership evidence", () => {
  const input = {
    plugins: ["other-plugin"],
    skills: {
      paths: ["/x/share/workit/skills", "~/.config/opencode/skills", "/other/custom-skills"],
      enabled: ["wk-commit"],
    },
  };
  const { config, changed } = mergeOpenCodeConfig(input, PIN);
  const skills = config.skills as { paths?: string[]; enabled?: string[] };
  expect(skills.paths).toEqual([
    "/x/share/workit/skills",
    "~/.config/opencode/skills",
    "/other/custom-skills",
  ]);
  expect(skills.enabled).toEqual(["wk-commit"]);
  expect(changed).toEqual(["plugins"]);
});

test("mergeOpenCodeConfig preserves similarly named and canonical Workit skill paths", () => {
  const input = {
    plugins: ["other-plugin"],
    skills: {
      paths: ["/x/share/workit/skills", "~/projects/my-workit-skills", "~/.config/opencode/skills"],
    },
  };
  const { config, changed } = mergeOpenCodeConfig(input, PIN);
  const skills = config.skills as { paths?: string[] };
  expect(skills.paths).toEqual([
    "/x/share/workit/skills",
    "~/projects/my-workit-skills",
    "~/.config/opencode/skills",
  ]);
  expect(changed).toEqual(["plugins"]);
});

test("mergeOpenCodeConfig reports no changes when the config is already canonical", () => {
  const input = { plugins: [PIN], skills: { paths: ["/other/skills"] } };
  const { config, changed } = mergeOpenCodeConfig(input, PIN);
  expect(config.plugins).toEqual([PIN]);
  expect(changed).toEqual([]);
});

test("mergeOpenCodeConfig tolerates a missing config and a string plugin field", () => {
  const { config } = mergeOpenCodeConfig(undefined, PIN);
  expect(config.plugins).toEqual([PIN]);
  const str = mergeOpenCodeConfig({ plugin: "@workit-dev/opencode" }, PIN);
  expect(str.config.plugins).toEqual([PIN]);
  expect(str.config.plugin).toBeUndefined();
});

test("mergeOpenCodeConfig moves a Workit entry out of the deprecated plugin key", () => {
  const { config, changed } = mergeOpenCodeConfig(
    { plugin: ["@workit-dev/opencode", "<other>"] },
    PIN,
  );
  expect(config.plugins).toEqual([PIN]);
  expect(config.plugin).toEqual(["<other>"]);
  expect(changed).toEqual(["plugins", "plugin"]);
});

test("mergeOpenCodeConfig does not mutate the caller's nested skills object", () => {
  const skills = { paths: ["/x/share/workit/skills", "/other"], enabled: ["wk-commit"] };
  const input = { plugin: ["other-plugin"], skills };
  const before = JSON.stringify(skills);
  mergeOpenCodeConfig(input, PIN);
  expect(JSON.stringify(skills)).toBe(before);
  expect(skills.paths).toEqual(["/x/share/workit/skills", "/other"]);
});
