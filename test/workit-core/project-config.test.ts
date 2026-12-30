import { expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import path from "node:path";

test("lint, format and types are checked by Bun itself, with no package for them", () => {
  const pkg = JSON.parse(readFileSync(path.resolve(import.meta.dir, "../../package.json"), "utf8"));

  for (const name of ["oxlint", "oxlint-tsgolint", "oxfmt", "typescript"])
    expect(pkg.devDependencies[name], name).toBeUndefined();
  // The lint/format file set lives in .oxlintrc.json / .oxfmtrc.json
  // (ignorePatterns), not in duplicated script arguments.
  expect(pkg.scripts.lint).toBe("bun lint --no-script");
  expect(pkg.scripts["lint:fix"]).toBe("bun lint --no-script --fix");
  expect(pkg.scripts.format).toBe("bun fmt --no-script");
  expect(pkg.scripts["format:check"]).toBe("bun fmt --no-script --check");
  const oxlintrc = Bun.JSONC.parse(
    readFileSync(path.resolve(import.meta.dir, "../../.oxlintrc.json"), "utf8"),
  ) as { options?: { denyWarnings?: boolean; typeAware?: boolean } };
  expect(oxlintrc.options?.denyWarnings).toBe(true);
  expect(oxlintrc.options?.typeAware).toBe(true);
  expect(pkg.scripts.check).toBe(
    "bun run build && bun run lint && bun run format:check && bun run test && bun run test:packaging && bun run typecheck",
  );
});

test("CI enforces lint and format checks", () => {
  const workflow = readFileSync(
    path.resolve(import.meta.dir, "../../.github/workflows/ci.yml"),
    "utf8",
  );

  expect(workflow).toContain('"bun run lint"');
  expect(workflow).toContain('"bun run format:check"');
});

test("lefthook's install postinstall never runs on dependency install", () => {
  // `lefthook install` from the npm package's postinstall ignores
  // no_auto_install and writes into the .git/hooks shared by every worktree.
  // Hooks are opt-in via `bun run hooks:install` only (scripts/install-hooks.ts
  // runs `lefthook install` and strips another checkout's absolute path). bun
  // blocks the script unless lefthook is trusted; pnpm and yarn are told not
  // to build it; npm cannot install this workspace (workspace: protocol).
  const pkg = JSON.parse(readFileSync(path.resolve(import.meta.dir, "../../package.json"), "utf8"));
  expect(pkg.trustedDependencies ?? []).not.toContain("lefthook");
  expect(pkg.pnpm?.neverBuiltDependencies).toContain("lefthook");
  expect(pkg.dependenciesMeta?.lefthook?.built).toBe(false);
  expect(pkg.scripts["hooks:install"]).toBe("bun scripts/install-hooks.ts");
  const lefthook = readFileSync(path.resolve(import.meta.dir, "../../lefthook.yml"), "utf8");
  expect(lefthook).toContain("no_auto_install: true");
});
