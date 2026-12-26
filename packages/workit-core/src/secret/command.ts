// How the words after `--` become the command that a shell runs: the person
// reads it, the gates judge it and the shell gets it, all from here.

/** For `sh`, or for `cmd.exe`, where only double quotes hold a word together. */
const quoted = (word: string, windows: boolean): string => {
  if (/^[\w@%+=:,./-]+$/u.test(word) && !(windows && word.includes("%"))) return word;
  return windows ? `"${word.replaceAll('"', '""')}"` : `'${word.replaceAll("'", `'\\''`)}'`;
};

/** One word is a script as it stands (`-- 'a | b'`); several are one command with its arguments. */
export const commandOf = (words: readonly string[], platform = process.platform): string =>
  words.length === 1 ? words[0] : words.map((word) => quoted(word, platform === "win32")).join(" ");
