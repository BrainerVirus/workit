import { afterEach, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import {
  CODEX_LEGACY_MARKETPLACE as OLD,
  CODEX_AGENT_FILES,
  codexMarketplaceDoubt,
  codexMigrationSteps,
} from "@/packages/workit-cli/src/upgrade/codex-marketplace";

const dirs: string[] = [];
afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

const configWith = (toml: string): string => {
  const dir = mkdtempSync(path.join(os.tmpdir(), "workit-codex-mkt-"));
  dirs.push(dir);
  const file = path.join(dir, "config.toml");
  writeFileSync(file, toml);
  return file;
};

const commands = (steps: ReturnType<typeof codexMigrationSteps>): string[] =>
  (steps ?? []).map((step) => step.args.join(" "));

test("an inventory-only old install never removes a marketplace config.toml does not list", () => {
  // `codex plugin marketplace remove <absent>` exits 1, which would fail the upgrade.
  const file = configWith(`[plugins."workit@${OLD}"]\nenabled = true\n`);
  const steps = commands(codexMigrationSteps(file, { installed: true }));
  expect(steps.some((step) => step.startsWith("plugin marketplace remove"))).toBe(false);
  expect(steps.slice(-2)).toEqual(["plugin add workit@workit", `plugin remove workit@${OLD}`]);
});

test("an old marketplace goes before the new one is added, its plugin only after the new one is in", () => {
  const file = configWith(
    `[marketplaces.${OLD}]\nsource = "https://github.com/BrainerVirus/workit.git"\n\n[plugins."workit@${OLD}"]\nenabled = true\n`,
  );
  expect(commands(codexMigrationSteps(file))).toEqual([
    `plugin marketplace remove ${OLD}`,
    "plugin marketplace add https://github.com/BrainerVirus/workit.git",
    "plugin add workit@workit",
    `plugin remove workit@${OLD}`,
  ]);
});

test("a config.toml already on workit needs no migration", () => {
  const file = configWith('[marketplaces.workit]\nsource = "x"\n\n[plugins."workit@workit"]\n');
  expect(codexMigrationSteps(file)).toBeNull();
});

test("the user's own marketplace under the old name is left alone, with or without their own workit", () => {
  const market = `[marketplaces.${OLD}]\nsource_type = "local"\nsource = "/src/gym"\n`;
  expect(
    codexMigrationSteps(configWith(`${market}\n[plugins."tool@${OLD}"]\nenabled = true\n`)),
  ).toBeNull();
  const file = configWith(`${market}\n[plugins."workit@${OLD}"]\nenabled = true\n`);
  const cached = path.join(path.dirname(file), `plugins/cache/${OLD}/workit/1.0.0/.codex-plugin`);
  mkdirSync(cached, { recursive: true });
  const manifest = (repository: string) =>
    writeFileSync(path.join(cached, "plugin.json"), JSON.stringify({ name: "workit", repository }));
  manifest("https://github.com/me/gym");
  expect(codexMigrationSteps(file)).toBeNull();
  // Workit's own plugin from that marketplace moves; the marketplace still stays.
  manifest("https://github.com/BrainerVirus/workit");
  expect(commands(codexMigrationSteps(file))).toEqual([
    "plugin marketplace add https://github.com/BrainerVirus/workit.git",
    "plugin add workit@workit",
    `plugin remove workit@${OLD}`,
  ]);
});

test("the move is refused while a marketplace of the user's has the name workit", () => {
  const file = configWith(
    `[marketplaces.workit]\nsource = "/src/gym"\n\n[plugins."workit@${OLD}"]\nenabled = true\n`,
  );
  expect(() => codexMigrationSteps(file)).toThrow("codex plugin marketplace remove workit");
});

test("the agent files uninstall takes are the ones the plugin ships", () => {
  const shipped = readdirSync(path.join(import.meta.dir, "../../packages/workit-codex/agents"));
  expect([...CODEX_AGENT_FILES].toSorted()).toEqual(shipped.toSorted());
});

test("a clone no config names goes when it is Workit's or says nothing, and stays when its remote is another's", () => {
  const home = path.dirname(configWith('model = "x"\n'));
  const clone = path.join(home, ".tmp/marketplaces/workit");
  const origin = (url: string) => {
    mkdirSync(path.join(clone, ".git"), { recursive: true });
    writeFileSync(path.join(clone, ".git/config"), `[remote "origin"]\n\turl = ${url}\n`);
    return codexMarketplaceDoubt(home, "workit");
  };
  expect(codexMarketplaceDoubt(home, "workit")).toBeUndefined();
  mkdirSync(clone, { recursive: true });
  expect(codexMarketplaceDoubt(home, "workit")).toBeNull();
  expect(origin("https://github.com/BrainerVirus/workit.git")).toBeNull();
  expect(origin("https://github.com/me/gym.git")).toContain("https://github.com/me/gym.git");
});
