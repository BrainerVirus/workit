import { createHash } from "node:crypto";

/** A 48-bit key from a string: an exact JS number, unique enough for one user's files. */
export const hash48 = (text: string): number =>
  createHash("sha256").update(text).digest().readUIntBE(0, 6);
