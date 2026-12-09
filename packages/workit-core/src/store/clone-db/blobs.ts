// Content-addressed blobs in the per-clone store.db (schema.ts): zstd on
// write, decompressed on read, and the retention `workit gc --store` applies.
import { zstdCompressSync, zstdDecompressSync } from "node:zlib";
import type { ThreadsStore } from "../threads/store";

/** How long an unreferenced blob is kept: it may belong to a row not written yet. */
export const BLOB_UNREFERENCED_MS = 30 * 86_400_000;

const key = (hex: string): Uint8Array => Buffer.from(hex, "hex");

/** Stores `content` under its sha256 `hex`; storing it again only moves its time to `now`. */
export const putBlob = (store: ThreadsStore, hex: string, content: Buffer, now: number): void => {
  const bytes = zstdCompressSync(content);
  store.write((db) =>
    db.run(
      "INSERT INTO blob (digest, bytes, size, created_at) VALUES ($digest, $bytes, $size, $at) " +
        "ON CONFLICT (digest) DO UPDATE SET created_at = excluded.created_at",
      { digest: key(hex), bytes, size: content.length, at: now },
    ),
  );
};

/** The blob stored under sha256 `hex`, or null. */
export const getBlob = (store: ThreadsStore, hex: string): Buffer | null => {
  const row = store.db.get("SELECT bytes FROM blob WHERE digest = $digest", { digest: key(hex) });
  return row ? zstdDecompressSync(row.bytes as Uint8Array) : null;
};

export type BlobPruneReport = { removed: number; removedBytes: number; kept: number };

/**
 * Drops each blob older than BLOB_UNREFERENCED_MS whose sha256 hex is not in
 * `referenced`; `removedBytes` counts raw sizes. `dryRun` only reports.
 */
export const pruneBlobs = (
  store: ThreadsStore,
  options: { referenced: ReadonlySet<string>; now?: number; dryRun?: boolean },
): BlobPruneReport => {
  const cutoff = (options.now ?? Date.now()) - BLOB_UNREFERENCED_MS;
  return store.write((db) => {
    const report: BlobPruneReport = { removed: 0, removedBytes: 0, kept: 0 };
    for (const row of db.all("SELECT digest, size, created_at FROM blob")) {
      const digest = row.digest as Uint8Array;
      if (
        Number(row.created_at) >= cutoff ||
        options.referenced.has(Buffer.from(digest).toString("hex"))
      ) {
        report.kept += 1;
        continue;
      }
      if (!options.dryRun) db.run("DELETE FROM blob WHERE digest = $digest", { digest });
      report.removed += 1;
      report.removedBytes += Number(row.size);
    }
    return report;
  });
};
