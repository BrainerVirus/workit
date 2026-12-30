// OpenCode Desktop asks the person to enable a part that a plugin brings for its window (an
// export `./gui-experimental`). The package of Workit has none since #1508: what it shows
// stands in the conversation.
import { expect, test } from "bun:test";
import {
  listTarball,
  packWorkspacePackages,
  readTarballFile,
  SLOW_TEST_TIMEOUT_MS,
} from "@/test/shared/helpers/packages";

test(
  "Given the packed OpenCode package, Then it exports the plugin and its terminal part only, and holds no file of a panel",
  () => {
    const { tarball } = packWorkspacePackages().find(
      ({ packageName }) => packageName === "@workit-dev/opencode",
    )!;
    const manifest = JSON.parse(readTarballFile(tarball, "package.json")) as {
      exports: Record<string, string>;
    };
    expect(Object.keys(manifest.exports).toSorted()).toEqual([".", "./tui"]);
    expect(listTarball(tarball).filter((file) => /gui|panel/u.test(file))).toEqual([]);
  },
  SLOW_TEST_TIMEOUT_MS,
);
