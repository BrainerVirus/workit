// A session that comes back, or a slice that is made again, whose scratch folder
// was packed meanwhile is told so in one line (#1545), never left with an empty
// one in silence. It is told and not unpacked: that may take gigabytes and
// minutes, and the command never writes over what is there.
import fs from "node:fs";
import path from "node:path";
import { leadOf } from "./procs-stamp";
import { readOldNotes, waitingFolders } from "./old-notes-store";
import { OWN_SCRATCH_FILES } from "./scratch-names";

/** `dir` is not there, or holds only what Workit itself puts into a scratch dir. */
export const isBareScratch = (dir: string): boolean => {
  try {
    return fs.readdirSync(dir).every((name) => OWN_SCRATCH_FILES.has(name));
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === "ENOENT";
  }
};

const NAMES_SHOWN = 3;
const command = (name: string) => `workit gc --restore ${name}`;

/** What `session` has to hear of its own folders that were packed and are not back; null without one. */
export const packedOfSession = (session: string, env = process.env): string | null => {
  const lead = leadOf(session);
  const own = readOldNotes(env)
    .notes.filter(
      (note) =>
        note.session !== null &&
        !note.released &&
        leadOf(note.session) === lead &&
        isBareScratch(note.from),
    )
    .toSorted((a, b) => Date.parse(b.packedAt) - Date.parse(a.packedAt));
  if (!own.length) return null;
  const [{ from, name }] = own;
  if (own.length === 1)
    return `Workit: nobody used this session's scratch folder ${from} for a while, so it is packed. Nothing of it is lost; it comes back with: ${command(name)}`;
  const rest = own.length - NAMES_SHOWN;
  return `Workit: nobody used ${own.length} scratch folders of this session for a while, so they are packed: ${own
    .slice(0, NAMES_SHOWN)
    .map((note) => note.name)
    .join(
      ", ",
    )}${rest > 0 ? ` and ${rest} more (workit gc --packed)` : ""}. Nothing is lost; one comes back with: ${command("<name>")}`;
};

/** The same for a new scratch dir in the place `dir` of an earlier one; null when none was there. */
export const packedFrom = (dir: string, env = process.env): string | null => {
  if (!isBareScratch(dir)) return null;
  const waits = waitingFolders(env).find(({ origin }) => origin.from === dir);
  const note = readOldNotes(env)
    .notes.filter(({ from }) => from === dir)
    .toSorted((a, b) => Date.parse(b.packedAt) - Date.parse(a.packedAt))
    .at(0);
  const name = waits ? `${waits.repoDir}/${path.basename(waits.path)}` : note?.name;
  return name
    ? `the scratch folder is new; the one that an earlier worker had there is kept, and takes its place with: ${command(name)}`
    : null;
};
