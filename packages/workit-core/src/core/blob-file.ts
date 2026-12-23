// Blob files under `<store root>/blobs/<dir>/<hex><ext>`, content addressed:
// the copy `workit check` prints the path of, and verifier captures. Node
// built-ins only: the ledger imports it, so it stays on the hooks' path,
// which never loads SQLite (core/blob-store.ts reaches store.db).
import { createHash } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { redactText } from "../forge/redact";

/** Sets the file's time to now; false when there is no such file. */
const renewed = (file: string): boolean => {
  const now = new Date();
  try {
    fs.utimesSync(file, now, now);
    return true;
  } catch {
    return fs.existsSync(file);
  }
};

/**
 * Store `content` under `<storeRoot>/blobs/<dir>/<hex><ext>` (content
 * addressed, so concurrent writers of the same blob agree). A blob already
 * there only gets a new time: gc prunes by age, and it was just cited again.
 * Returns the path relative to the store root, or null when the write fails.
 */
export function storeFileBlob(
  storeRoot: string,
  dir: "logs" | "captures",
  content: string | Buffer,
  ext: string,
): { digest: string; ref: string } | null {
  const digest = `sha256:${createHash("sha256").update(content).digest("hex")}`;
  const ref = `blobs/${dir}/${digest.slice("sha256:".length)}${ext}`;
  const file = path.join(storeRoot, ref);
  try {
    if (!renewed(file)) {
      fs.mkdirSync(path.dirname(file), { recursive: true });
      const temp = `${file}.${process.pid}.${Date.now()}.tmp`;
      fs.writeFileSync(temp, content, { mode: 0o600 });
      fs.renameSync(temp, file);
    }
    return { digest, ref };
  } catch {
    return null;
  }
}

/** The largest capture file a verdict stores (`--capture`). */
export const CAPTURE_MAX_BYTES = 5 * 1024 * 1024;

export type StoredCapture = { digest: string; ref: string; name: string; bytes: number };

/**
 * Store a verifier's capture (a log, screenshot or HTTP transcript) under
 * `<storeRoot>/blobs/captures/<hex><ext>`. A text capture is redacted like a
 * check log first; a binary one is stored as is. Refused when the file is
 * missing, not a regular file or over CAPTURE_MAX_BYTES.
 */
export function storeCapture(storeRoot: string, file: string): StoredCapture | Error {
  let stat: fs.Stats;
  try {
    stat = fs.statSync(file);
  } catch {
    return new Error(`--capture ${file}: no such file`);
  }
  if (!stat.isFile()) return new Error(`--capture ${file}: not a regular file`);
  if (stat.size > CAPTURE_MAX_BYTES)
    return new Error(
      `capture_too_large: --capture ${file} is ${stat.size} bytes, over the ${CAPTURE_MAX_BYTES} byte cap`,
    );
  let content: string | Buffer;
  try {
    content = fs.readFileSync(file);
  } catch (error) {
    return new Error(`--capture ${file}: ${(error as Error).message}`);
  }
  if (!content.includes(0))
    try {
      content = redactText(new TextDecoder("utf-8", { fatal: true }).decode(content));
    } catch {
      // Not UTF-8: a binary capture is stored as is.
    }
  const ext = path.extname(file).toLowerCase();
  const stored = storeFileBlob(
    storeRoot,
    "captures",
    content,
    /^\.[a-z0-9]{1,10}$/u.test(ext) ? ext : "",
  );
  if (!stored) return new Error(`--capture ${file}: could not write it to the store`);
  return { ...stored, name: path.basename(file), bytes: Buffer.byteLength(content) };
}
