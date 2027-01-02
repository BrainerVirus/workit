// #614: `workit doctor` checks each config file against its published JSON
// Schema and names the file and the JSON path of every bad value.
import { afterAll, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { runDoctor } from "@/packages/workit-cli/src/admin/doctor";

const scratch = mkdtempSync(path.join(os.tmpdir(), "wk-doctor-schema-"));
afterAll(() => rmSync(scratch, { recursive: true, force: true }));

let count = 0;
const doctorOn = (files: Record<string, unknown>) => {
  const configDir = path.join(scratch, `config-${count++}`);
  mkdirSync(configDir, { recursive: true });
  for (const [name, value] of Object.entries(files))
    writeFileSync(path.join(configDir, name), `${JSON.stringify(value, null, 2)}\n`);
  const { checks } = runDoctor({
    host: "cli",
    cwd: scratch,
    home: scratch,
    configDir,
    stateDir: path.join(scratch, "state"),
    env: { PATH: process.env.PATH ?? "", WORKIT_CONFIG: configDir },
  });
  return { checks, dir: configDir };
};
const row = (files: Record<string, unknown>) =>
  doctorOn(files).checks.find((check) => check.id === "config_schema")!;

test("Given a workspaces.json with an invalid value, When doctor runs, Then it names the file and the JSON path", () => {
  const check = row({
    "workspaces.json": {
      workspaces: [{ name: "work", glob: "/home/u/work/**", changelog: "sometimes", typo: true }],
    },
  });
  expect(check.status).toBe("warn");
  const file = path.join(scratch, `config-${count - 1}`, "workspaces.json");
  expect(check.detail).toContain(
    `${file} workspaces[0].changelog: "sometimes" is not one of off|update|create`,
  );
  expect(check.detail).toContain(`${file} workspaces[0].typo: unknown key "typo"`);
});

test("Given config files that match their schemas, When doctor runs, Then the row passes", () => {
  const check = row({
    "workspaces.json": {
      $schema: "https://unpkg.com/@workit-dev/core/schemas/workspaces.json",
      workspaces: [{ name: "work", glob: "/home/u/work/**", changelog: "update" }],
    },
    "config.json": { locale: "en", updates: "prompt" },
  });
  expect(check.status).toBe("pass");
});

test("Given a config.json with the timezone key older wizards wrote, When doctor runs, Then it names the key obsolete with the removal fix", () => {
  const check = row({ "config.json": { locale: "en", timezone: "America/Santiago" } });
  const file = path.join(scratch, `config-${count - 1}`, "config.json");
  expect(check.status).toBe("warn");
  expect(check.detail).toContain(`${file} timezone: obsolete key (the setup wizard wrote it`);
  expect(check.detail).not.toContain("unknown key");
  expect(check.fix).toBe(`delete "timezone" from ${file}`);
});

test("Given the model settings that 5.1 took out, When doctor runs, Then one info row says that they are ignored, wherever they stand, and the schema row has nothing against them", () => {
  const { checks, dir } = doctorOn({
    "config.json": { locale: "en", requestsModels: { openai: "small" } },
    "workspaces.json": {
      models: { enforce: "strict" },
      workspaces: ["one", "two"].map((name) => ({
        name,
        glob: `/home/u/${name}/**`,
        models: { allowLeadOverride: true },
        fanout: { tierModels: { hard: "opus" } },
      })),
    },
  });
  expect(checks.find(({ id }) => id === "config_schema")?.status).toBe("pass");
  const old = checks.filter(({ id }) => id === "removed_settings");
  expect(old).toHaveLength(1);
  expect(old[0].status).toBe("info");
  for (const said of [
    `requestsModels in ${path.join(dir, "config.json")}: No longer read, ignored`,
    "models.enforce, workspaces[0].models.allowLeadOverride, workspaces[1].models.allowLeadOverride in ",
    "workspaces[0].fanout.tierModels, workspaces[1].fanout.tierModels in ",
  ])
    expect(old[0].detail).toContain(said);
});

test("Given OpenCode, When builder and judge both run on the lead's model, Then doctor says it once, and not once one of them has its own", () => {
  const helpers = (models: unknown) => {
    const dir = path.join(scratch, `models-${count++}`);
    mkdirSync(path.join(dir, ".config", "opencode"), { recursive: true });
    writeFileSync(path.join(dir, ".config", "opencode", "opencode.json"), "{}\n");
    writeFileSync(path.join(dir, "workspaces.json"), JSON.stringify({ models }));
    return runDoctor({
      host: "cli",
      cwd: scratch,
      home: dir,
      configDir: dir,
      stateDir: path.join(scratch, "state"),
      env: { PATH: process.env.PATH ?? "", WORKIT_CONFIG: dir },
    }).checks.filter((check) => check.id === "helper_models");
  };
  const none = helpers({});
  expect(none).toHaveLength(1);
  expect(none[0].status).toBe("info");
  expect(none[0].detail).toContain(
    "on opencode the implementer and its judge both run on the lead",
  );
  expect(helpers({ lead: "a/big", roles: { verifier: "a/big" } })).toHaveLength(1);
  // The same model at another effort is still the lead's model.
  const other = { model: "a/big", effort: "high" };
  expect(helpers({ lead: "a/big#low", roles: { reviewer: other } })).toHaveLength(1);
  expect(helpers({ roles: { reviewer: { opencode: "a/other" } } })).toEqual([]);
  expect(helpers({ roles: { implementer: { standard: "a/small" } } })).toEqual([]);
});

test("Given workspaces.json with a legacy @brainervirus $schema URL, When doctor runs, Then config_schema warns with the @workit-dev URL", () => {
  const dir = path.join(scratch, `legacy-schema-${count++}`);
  mkdirSync(dir, { recursive: true });
  writeFileSync(
    path.join(dir, "workspaces.json"),
    JSON.stringify({
      $schema: "https://unpkg.com/@brainervirus/workit-core/schemas/workspaces.json",
    }),
  );
  const check = runDoctor({
    host: "cli",
    cwd: scratch,
    home: dir,
    configDir: dir,
    stateDir: path.join(scratch, "state"),
    env: { PATH: process.env.PATH ?? "", WORKIT_CONFIG: dir },
  }).checks.find((one) => one.id === "config_schema");
  expect(check?.status).toBe("warn");
  expect(check?.detail).toContain("@brainervirus");
  expect(check?.fix).toContain("https://unpkg.com/@workit-dev/core/schemas/workspaces.json");
});
