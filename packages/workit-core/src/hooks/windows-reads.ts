// What Workit reads of Windows shells' variables. The read-only allowlists
// for PowerShell and `cmd /c` statements went with the opaque-writer denies
// they fed (#1048).

/** A cmd variable reference: `%X%`, or `!X!` under delayed expansion. */
export const CMD_VAR = /%[^%\s]+%|![^!\s]+!/;
