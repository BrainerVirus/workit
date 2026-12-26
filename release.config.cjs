module.exports = {
  branches: ["main"],
  // The @workit-dev packages restarted at 1.0.0. semantic-release only reads
  // tags that match this format, so the v1.0.0..v14.x tags of the
  // old-scope packages never seed a version: with no workit-dev-v* tag the
  // next release is 1.0.0. analyze-release-scope.ts and the publish, sync and
  // backfill scripts share the prefix (TAG_PREFIX).
  tagFormat: "workit-dev-v${version}",
  plugins: [
    // AR-16: path-gated release decision — prints major|minor|patch only when
    // product paths changed since the previous workit-dev-v* tag; empty output skips the
    // release entirely (no tag, no publish, no sync PR). Key is
    // analyzeCommitsCmd: @semantic-release/exec v7 renamed it from analyzeCmd
    // and silently ignores the old name.
    [
      "@semantic-release/exec",
      {
        analyzeCommitsCmd: "bun packages/workit-core/scripts/analyze-release-scope.ts",
      },
    ],
    // The release's hand-written CHANGELOG.md entries lead its notes: notes
    // from each generateNotes plugin are joined in list order, so this block
    // (between `<!-- workit:changelog <tag> -->` markers, at most 24,000
    // characters) comes before the PR-title list below; it prints nothing when
    // the release has no entries. prepare moves the entries from [Unreleased]
    // into `## [<version>] - <date>` in this checkout only: a release never
    // writes back to main, which gets the same split from a PR running
    // `workit changelog roll` (entries belong to the first tag holding them, so
    // an unrolled main never repeats a shipped entry). Both run the CLI from
    // this checkout's source, never from npm: the release is cut from the code
    // it ships.
    [
      "@semantic-release/exec",
      {
        generateNotesCmd:
          "bun packages/workit-cli/src/main.ts changelog release ${nextRelease.version} --no-write --notes-out - --notes-format github --tag-prefix workit-dev-v",
        prepareCmd:
          "bun packages/workit-cli/src/main.ts changelog release ${nextRelease.version} --tag-prefix workit-dev-v",
      },
    ],
    // Conventional Commits preset formats notes; analyze-release-scope owns
    // bump selection, including `!` and BREAKING CHANGE on any commit type.
    [
      "@semantic-release/release-notes-generator",
      {
        preset: "conventionalcommits",
        // analyze-release-scope releases on a product-path change of ANY type,
        // but the preset lists only feat/fix/perf/revert by default, so a
        // refactor-, docs- or chore-only release shipped header-only notes
        // (v8.38.3, v8.37.4, …). Every type that can release gets a section.
        // The scoped chore(release) entry comes first (the writer takes the
        // first match) and hides the manifest-sync commits.
        presetConfig: {
          types: [
            { type: "feat", section: "Features" },
            { type: "fix", section: "Bug Fixes" },
            { type: "perf", section: "Performance Improvements" },
            { type: "revert", section: "Reverts" },
            { type: "refactor", section: "Code Refactoring" },
            { type: "docs", section: "Documentation" },
            { type: "test", section: "Tests" },
            { type: "build", section: "Build System" },
            { type: "ci", section: "Continuous Integration" },
            { type: "chore", scope: "release", hidden: true },
            { type: "chore", section: "Miscellaneous Chores" },
            { type: "style", section: "Styles", hidden: true },
          ],
        },
        // Notes come from PR titles (squash = PR title, blank body). Defence in
        // depth for any commit body that still reaches the parser: drop git
        // trailers and keep a breaking note to its first paragraph, so release
        // notes never repeat whole commit messages or Co-Authored-By lines.
        // It also keeps the body under GitHub's 125000-character limit: the
        // first release (no workit-dev-v tag) gets a short body pointing at
        // CHANGELOG.md, and an oversized one is cut with a compare link. The
        // GitHub release and every ${nextRelease.notes} reader get that body.
        writerOpts: { finalizeContext: require("./scripts/clean-release-notes.cjs") },
      },
    ],
    // AR-02: verify-time rewrite runs FIRST — before any npm plugin's
    // verification — so package verification never sees a workspace:* manifest.
    [
      "@semantic-release/exec",
      {
        verifyConditionsCmd: "bun packages/workit-core/scripts/rewrite-workspace-deps.ts",
      },
    ],
    // AR-16: bumpers only — selective publishing is owned by publish-changed
    // below, so identical-content packages stop reaching the registry.
    ["@semantic-release/npm", { pkgRoot: "packages/workit-core", npmPublish: false }],
    ["@semantic-release/npm", { pkgRoot: "packages/workit-mcp", npmPublish: false }],
    ["@semantic-release/npm", { pkgRoot: "packages/workit-cli", npmPublish: false }],
    ["@semantic-release/npm", { pkgRoot: "packages/workit-opencode", npmPublish: false }],
    ["@semantic-release/npm", { pkgRoot: "packages/workit-codex", npmPublish: false }],
    ["@semantic-release/npm", { pkgRoot: "packages/workit-antigravity", npmPublish: false }],
    ["@semantic-release/npm", { pkgRoot: "packages/workit-claude-code", npmPublish: false }],
    // AR-02/RR-01: prepare-time rewrite AFTER version bumps, then rebuild so
    // every bundle embeds the version being released (the CI build ran before
    // the bump, so `workit --version` and npx hints reported the previous one).
    // verify-bundle-sources fails the release if a bundle inlined a registry
    // copy of a workspace package instead of the tagged source.
    [
      "@semantic-release/exec",
      {
        prepareCmd:
          "bun packages/workit-core/scripts/rewrite-workspace-deps.ts && bun packages/workit-core/scripts/verify-bundle-sources.ts --installs-only && bun run build && bun packages/workit-core/scripts/verify-bundle-sources.ts",
      },
    ],
    // The GitHub release is created BEFORE npm publishing: plugins of one
    // step run in list order, and a publish failure used to stop the chain
    // before this plugin ran (v8.41.0: tag and packages, no release or
    // notes). A failing publishCmd below still fails the job.
    "@semantic-release/github",
    // AR-16: publish only packages with payload changes since the release the
    // registry serves for each. ${lastRelease.gitTag} is mandatory here:
    // semantic-release creates the NEW release tag before publish plugins run,
    // so latestTag() inside the script would resolve to the release being cut
    // and skip everything. It renders empty on the first release (1.0.0),
    // which ships every package.
    [
      "@semantic-release/exec",
      {
        publishCmd:
          "bun packages/workit-core/scripts/publish-changed-packages.ts ${lastRelease.gitTag}",
        // The job summary names the one command that brings the roll and the
        // manifests to main (docs/agents/release.md).
        successCmd: "bun scripts/after-release.ts --summary",
      },
    ],
  ],
};
