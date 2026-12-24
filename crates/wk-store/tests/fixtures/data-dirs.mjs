// What workit-paths.mjs answers for each case of test/fixtures/store-dir.json,
// as JSON: the data directory, and the one of a gate, which gets the account's
// home as its only variable. `home` is this machine's own account, which Node
// falls back to. Run by ../store_dir.rs.
import { readFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { dataDir } from "../../../../packages/workit-core/src/core/workit-paths.mjs";

const NODE_NAME = { linux: "linux", macos: "darwin", windows: "win32" };
const fixture = new URL("../../../../test/fixtures/store-dir.json", import.meta.url);
const host = { posix: { ...path.posix }, windows: { ...path.win32 } };

const answers = JSON.parse(readFileSync(fixture, "utf8")).map((entry) => {
  // The resolver asks this module, so here it answers as that system.
  const { join, isAbsolute } = entry.platform === "windows" ? host.windows : host.posix;
  Object.assign(path, { join, isAbsolute });
  // Node reads these two itself, from the process and not from `env`.
  for (const name of ["HOME", "USERPROFILE"]) {
    if (entry.env[name] === undefined) delete process.env[name];
    else process.env[name] = entry.env[name];
  }
  const platform = NODE_NAME[entry.platform];
  const account = { HOME: entry.account_home, USERPROFILE: entry.account_home };
  return {
    data: dataDir(entry.env, platform),
    gate: path.join(dataDir(account, platform), "store"),
  };
});
process.stdout.write(JSON.stringify({ home: os.userInfo().homedir, answers }));
