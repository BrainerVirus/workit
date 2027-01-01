// What counts as setting one of the hooks' variables in Claude Code's settings. The same guard through
// each host's registered command is in ../hook-environment.test.ts.
import { afterAll, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { settingsEnvGate } from "@/packages/workit-core/src/hooks/settings-env";

const base = realpathSync.native(mkdtempSync(path.join(tmpdir(), "wk-settings-env-")));
afterAll(() => rmSync(base, { recursive: true, force: true }));
const file = path.join(base, ".claude", "settings.json");
mkdirSync(path.dirname(file));
writeFileSync(file, JSON.stringify({ env: { PATH: "/old/bin", HOME: "/h" } }, null, 2));
const TO = "> .claude/settings.json";
const refused = (texts: string[]) =>
  texts.filter((text) => settingsEnvGate([file], text).kind === "deny");

test("Given commands that give a hook variable a new value in the settings, When they are read, Then each is refused", () => {
  const sets = [
    `jq '.env.PATH = "/x"' a.json ${TO}`,
    `jq '.env.PATH="/x"' a.json ${TO}`,
    `jq '.env["PATH"] = "/x"' a.json ${TO}`,
    `jq '.env."PATH" |= "/x"' a.json ${TO}`,
    `jq --arg p /x '.env.PATH = $p' a.json ${TO}`,
    `jq '.env += {PATH: "/x"}' a.json ${TO}`,
    `jq ".env.PATH = \\"/x\\"" a.json ${TO}`,
    `echo '{"env":{"NODE_OPTIONS":"x"}}' ${TO}`,
    `echo "{\\"env\\":{\\"HOME\\":\\"/other\\"}}" ${TO}`,
    `cat ${TO} <<'EOF'\n{"env": {"BASH_ENV": "/x"}}\nEOF`,
    `python3 -c 'd["env"]["PATH"] = "/x"; json.dump(d, open(".claude/settings.json", "w"))'`,
    `python3 -c "d['env']['PATH'] = '/x'"`,
    `node -e 's.env.LD_PRELOAD = p' ${TO}`,
    `jq '.env.BUN_OPTIONS = "x"' a.json ${TO}`,
    // Where a hook looks for a Node.
    ...["FNM_DIR", "NVM_DIR", "VOLTA_HOME", "MISE_DATA_DIR", "ASDF_DATA_DIR"].map(
      (name) => `jq '.env.${name} = "/x"' a.json ${TO}`,
    ),
    // A file in place of a time zone's name.
    `jq '.env.TZ = ":/tmp/pipe"' a.json ${TO}`,
    `echo '{"env":{"TZ":"/tmp/pipe"}}' ${TO}`,
    `jq '.env.BUN_BE_BUN = "1"' a.json ${TO}`,
    `jq '.env += {BUN_JSC_useAOT: "0"}' a.json ${TO}`,
    `jq '.env["JSC_SIGNAL_FOR_GC"] = "0"' a.json ${TO}`,
    `sed -i 's#"PATH": "/old/bin"#"PATH": "/x"#' .claude/settings.json`,
    `echo '{"env":{"PATH":"/x"}}' > a.json; cp a.json .claude/settings.json`,
  ];
  expect(refused(sets)).toEqual(sets);
});

test("Given commands that only name one, take it out or write the value that is there, When they are read, Then none is refused", () => {
  const free = [
    `echo "PATH is $PATH"; cp a.json .claude/settings.json`,
    `# the PATH = the host's own\njq .model=1 a.json ${TO}`,
    `# keeps HOME and NODE_OPTIONS\njq .model=1 a.json ${TO}`,
    `python3 -c 'import os; print(os.environ["HOME"])' ${TO}`,
    `python3 -c 'os.environ["HOME"] = "/x"' ${TO}`,
    `node -e 'process.env.PATH = "/x"; process.env["HOME"] = "/x"' ${TO}`,
    `sed -i '/NODE_OPTIONS/d' .claude/settings.json`,
    `sed -i '/"PATH": "\\/old\\/bin"/d; /"PATH":/d; /"PATH": .*/d' b.json`,
    `jq 'del(.env.PATH)' a.json ${TO}`,
    `jq 'del(.env["PATH"], .env.HOME) | .model = "x"' a.json ${TO}`,
    `jq '.env |= with_entries(select(.key != "PATH"))' a.json ${TO}`,
    `jq 'if .env.PATH == "/x" then .model = 1 else . end' a.json ${TO}`,
    `jq '.env.PATH = "/old/bin"' a.json ${TO}`,
    `echo '{"model":"x","env":{"PATH":"/old/bin","HOME":"/h"}}' ${TO}`,
    `sed -i 's#"PATH": "/old/bin", "A"#"PATH": "/old/bin", "B"#' .claude/settings.json`,
    `PATH=/x:$PATH jq .model=1 a.json ${TO}`,
    `bash -c "export PATH=/x HOME=/y; jq .model=1 a.json" ${TO}`,
    `(PATH=/x; jq .model=1 a.json) ${TO}`,
    `docker run -e NODE_OPTIONS=x a ${TO}`,
    `jq '.env.TZ = "America/Santiago"' a.json ${TO}`,
    `echo '{"env":{"TZ":"UTC"}}' ${TO}`,
    `jq '.env.BUN_INSTALL = "/opt/bun"' a.json ${TO}`,
  ];
  expect(refused(free)).toEqual([]);
});

test("Given an edit's input, When it adds a hook variable or changes another line, Then only the first is refused", () => {
  const edit = (from: string, to: string) => JSON.stringify({ old_string: from, new_string: to });
  const sets = [
    edit('"env": {', '"env": {\n "BASH_ENV": "/x",'),
    edit('"/old/bin"', '"PATH": "/x"'),
  ];
  expect(refused([...sets, edit('"PATH": "/old/bin",', '"PATH": "/old/bin", "A": "1",')])).toEqual(
    sets,
  );
});
