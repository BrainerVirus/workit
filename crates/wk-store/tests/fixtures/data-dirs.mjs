// What workit-paths.mjs answers for each case of test/fixtures/store-dir.json,
// as JSON: the data directory, and the one of a gate, which gets no variable
// but the account's home. Run by ../store_dir.rs.
import { readFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { dataDir } from "../../../../packages/workit-core/src/core/workit-paths.mjs";

const NODE_NAME = { linux: "linux", macos: "darwin", windows: "win32" };
const fixture = new URL("../../../../test/fixtures/store-dir.json", import.meta.url);
const host = { posix: { ...path.posix }, windows: { ...path.win32 } };

const answers = JSON.parse(readFileSync(fixture, "utf8")).map((entry) => {
  // The resolver asks these two modules, so here they answer as that system.
  const { join, isAbsolute } = entry.platform === "windows" ? host.windows : host.posix;
  Object.assign(path, { join, isAbsolute });
  os.homedir = () => entry.account_home;
  return {
    data: dataDir(entry.env, NODE_NAME[entry.platform]),
    gate: path.join(dataDir({}, NODE_NAME[entry.platform]), "store"),
  };
});
process.stdout.write(JSON.stringify(answers));
