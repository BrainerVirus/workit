// The npm package of the OpenCode plugin brings the panel that OpenCode Desktop
// draws (docs/specs/catch-up-panel.md): the app finds it through the export
// `./gui-experimental`, which must name a file called plugin.toml.
import { expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import path from "node:path";
import {
  listTarball,
  packWorkspacePackages,
  readTarballFile,
  REPO_ROOT,
  SLOW_TEST_TIMEOUT_MS,
} from "@/test/shared/helpers/packages";

test(
  "Given the packed OpenCode package, Then its export names the panel's manifest, and the tarball has each file of the part as it is here",
  () => {
    const { tarball } = packWorkspacePackages().find(
      ({ packageName }) => packageName === "@workit-dev/opencode",
    )!;
    const manifest = JSON.parse(readTarballFile(tarball, "package.json")) as {
      exports: Record<string, string>;
    };
    expect(manifest.exports["./gui-experimental"]).toBe("./gui-experimental/plugin.toml");
    const part = listTarball(tarball).filter((entry) => entry.startsWith("gui-experimental/"));
    expect(part.toSorted()).toEqual([
      "gui-experimental/icons/go.svg",
      "gui-experimental/icons/run.svg",
      "gui-experimental/init.js",
      "gui-experimental/plugin.toml",
    ]);
    for (const file of part)
      expect(readTarballFile(tarball, file).trim(), file).toBe(
        readFileSync(path.join(REPO_ROOT, "packages/workit-opencode", file), "utf8").trim(),
      );
  },
  SLOW_TEST_TIMEOUT_MS,
);
