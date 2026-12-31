// OpenCode Desktop asks the person to enable a part that a plugin brings for its window (an
// export `./gui-experimental`). The package of Workit has one since #1359: the hidden field for a
// password, and no panel (#1508).
import { expect, test } from "bun:test";
import {
  listTarball,
  packWorkspacePackages,
  readTarballFile,
  SLOW_TEST_TIMEOUT_MS,
} from "@/test/shared/helpers/packages";

test(
  "Given the packed OpenCode package, Then it exports the plugin, its terminal part and the hidden field for the window, and holds no file of a panel",
  () => {
    const { tarball } = packWorkspacePackages().find(
      ({ packageName }) => packageName === "@workit-dev/opencode",
    )!;
    const manifest = JSON.parse(readTarballFile(tarball, "package.json")) as {
      exports: Record<string, string>;
    };
    expect(Object.keys(manifest.exports).toSorted()).toEqual([".", "./gui-experimental", "./tui"]);
    expect(
      listTarball(tarball)
        .filter((file) => /gui|panel/u.test(file))
        .toSorted(),
    ).toEqual(["gui-workit/catch-up.js", "gui-workit/init.js", "gui-workit/plugin.toml"]);
  },
  SLOW_TEST_TIMEOUT_MS,
);
