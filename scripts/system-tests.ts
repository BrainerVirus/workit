// What the macOS and Windows jobs run of test/, in one place: the jobs' selection
// (test.ts), the plan of a small PR (test-affected.ts) and the repo rule
// `test-on-its-system` (repo-rules/plugin.mts) all read it.

type Selection = {
  /** Folders whose every test file runs. */
  folders: readonly string[];
  /** Single test files elsewhere that run too. */
  files?: RegExp;
};

const PORTED = ["test/workit-core/", "test/artifacts/"];

export const SYSTEM_TESTS = {
  macos: { folders: PORTED },
  // The launchers start every hook, and Windows starts them its own way.
  windows: { folders: PORTED, files: /^test\/[^/]+\/[^/]*launcher\.test\.ts$/u },
} as const satisfies Record<string, Selection>;

export type SystemLeg = keyof typeof SYSTEM_TESTS;

const inFolders = (leg: SystemLeg, file: string): boolean =>
  SYSTEM_TESTS[leg].folders.some((folder) => file.startsWith(folder));

/** Whether the jobs of `leg` run the repo-relative test file outside their folders, by its name. */
export const runsByName = (leg: SystemLeg, file: string): boolean => {
  const { files }: Selection = SYSTEM_TESTS[leg];
  return !inFolders(leg, file) && (files?.test(file) ?? false);
};

/** Whether the jobs of `leg` run the repo-relative test file. */
export const runsOn = (leg: SystemLeg, file: string): boolean =>
  inFolders(leg, file) || runsByName(leg, file);
