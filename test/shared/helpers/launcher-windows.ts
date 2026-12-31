// What a launcher's quiet path leaves to the runtime on Windows only, by design: it does
// not read Windows paths (packages/workit-core/src/hooks/write-reach.ts, prefilter.ts), so
// every write and edit goes there, and so does any shell text with a path in it.
export const ON_WINDOWS = process.platform === "win32";

/** Whether Windows sends `command`, a read, to the runtime for the path in it. */
export const pathOnWindows = (command: string): boolean => ON_WINDOWS && /[\\/~]/u.test(command);
