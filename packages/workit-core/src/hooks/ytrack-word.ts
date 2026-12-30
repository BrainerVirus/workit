/** `text` with its quotes, backslashes and continued lines gone: a command word as the shell reads it. */
export const unquoted = (text: string): string => text.replace(/\\\r?\n|['"\\]/g, "");
/** `ytrack` where a command name can end: not glued to more of a name (`ytrack-notes`, `ytrack/x`, `ytrack.md`). */
export const YTRACK_WORD = /ytrack(?![\w/-]|\.(?!exe|cmd))/i;
/** Whether `text` may run ytrack: the one test the gate and both launchers share. */
export const namesYtrack = (text: string): boolean => {
  const bare = unquoted(text);
  return YTRACK_WORD.test(bare) || YTRACK_WORD.test(bare.replace(/`/g, ""));
};
