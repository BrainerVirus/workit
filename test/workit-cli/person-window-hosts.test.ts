// `setup --yes` and `uninstall --hosts --yes` from an agent's shell: the window
// asks (person-window.ts), here through a stand-in for zenity.
import { afterAll, beforeEach, expect, spyOn, test } from "bun:test";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import * as verbs from "@/packages/workit-core/src/hooks/delivery-verbs";
import type { Io } from "@/packages/workit-cli/src/output";
import { run as setup } from "@/packages/workit-cli/src/verbs/setup";
import { run as uninstall } from "@/packages/workit-cli/src/verbs/uninstall";
import { ALLOW, DENY, standIn, type Says } from "../shared/person-window";

const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "wk-person-window-hosts-")));
const zenity = path.join(root, "zenity");
const program = spyOn(verbs, "windowProgram").mockReturnValue(zenity);
afterAll(() => {
  program.mockRestore();
  fs.rmSync(root, { recursive: true, force: true });
});
let home = "";
let turn = 0;
beforeEach(() => {
  turn += 1;
  home = path.join(root, `home-${turn}`);
  fs.mkdirSync(path.join(home, ".codex"), { recursive: true });
  const plugin = path.join(home, ".cursor/plugins/local/workit");
  fs.mkdirSync(plugin, { recursive: true });
  fs.writeFileSync(path.join(plugin, "plugin.json"), "{}\n");
});

const call = async (verb: typeof setup, argv: string[], says: Says) => {
  standIn(zenity, path.join(home, "asked"), says);
  const out: string[] = [];
  const io: Io = {
    json: true,
    cwd: home,
    env: {
      HOME: home,
      PATH: process.env.PATH,
      CLAUDECODE: "1",
      WORKIT_SESSION_ID: "s1",
      WORKIT_STATE_DIR: path.join(home, "state"),
    },
    stdout: (text) => void out.push(text),
    stderr: () => {},
  };
  const code = await verb(argv, io);
  return { code, error: JSON.parse(out.at(-1) ?? "{}").error as string | undefined };
};
const window = () => fs.readFileSync(path.join(home, "asked"), "utf8");
const rules = () => path.join(home, ".codex/rules/workit.rules");
const cursor = () => path.join(home, ".cursor/plugins/local/workit");

test("Given an agent runs setup --yes, Then only the person's Allow writes the host's rules", async () => {
  const argv = ["--hosts=codex", "--yes"];
  const no = await call(setup, argv, DENY);
  expect([no.code, fs.existsSync(rules())]).toEqual([3, false]);
  expect(no.error).toEndWith('the user chose "Don\'t allow"');
  expect(window()).toMatch(
    /Codex: \d+ lines added to ~\/\.codex\/rules\/workit\.rules, 0 removed/u,
  );
  fs.rmSync(path.join(home, "state"), { recursive: true });
  expect((await call(setup, argv, ALLOW)).code).toBe(0);
  expect(fs.existsSync(rules())).toBe(true);
});

test("Given an agent runs uninstall --yes, Then only the person's Allow removes Workit", async () => {
  const argv = ["--hosts=cursor", "--yes"];
  const no = await call(uninstall, argv, DENY);
  expect([no.code, fs.existsSync(cursor())]).toEqual([3, true]);
  expect(window()).toContain("Cursor: delete ~/.cursor/plugins/local/workit\n");
  fs.rmSync(path.join(home, "state"), { recursive: true });
  expect((await call(uninstall, argv, ALLOW)).code).toBe(0);
  expect(fs.existsSync(cursor())).toBe(false);
});

test("Given a rule of the person's in Codex's rules file, Then the window of uninstall says that only Workit's go", async () => {
  await call(setup, ["--hosts=codex", "--yes"], ALLOW);
  fs.appendFileSync(rules(), "# mine\n");
  await call(uninstall, ["--hosts=codex", "--yes"], ALLOW);
  expect(window()).toContain("entries out of ~/.codex/rules/workit.rules\n");
  expect(fs.readFileSync(rules(), "utf8")).toBe("# mine\n");
});

test("Given an agent runs either without --yes, Then no window opens", async () => {
  expect((await call(setup, ["--hosts=codex"], ALLOW)).code).toBe(3);
  expect((await call(uninstall, ["--hosts=cursor"], ALLOW)).code).toBe(3);
  expect(fs.existsSync(path.join(home, "asked"))).toBe(false);
});
