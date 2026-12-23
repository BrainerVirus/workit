// The ledger reader as it was before the named queries (packages/workit-core
// ledger.ts at 61452a63d): one JSON.parse per line, the whole file in memory.
// Frozen on purpose: ledger-queries.test.ts holds every query to what it reads.
// Do not fix or tidy it.
import { createHash } from "node:crypto";
import fs from "node:fs";
import {
  LEDGER_VERSION,
  branchScope,
  chainHash,
  renameAwareBranch,
  supersedeAllowed,
  type BranchScope,
  type LedgerActor,
  type LedgerIntegrity,
  type LedgerResult,
  type ReadRow,
  type RowIntegrity,
  type UnverifiedReason,
} from "@/packages/workit-core/src/ledger";

const sha256 = (text: string): string => createHash("sha256").update(text).digest("hex");
const err = (code: "unavailable", error: string): LedgerResult<never> => ({
  ok: false,
  code,
  error,
});

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value);

const str = (value: unknown): string | null => (typeof value === "string" ? value : null);

const normalizeActor = (value: unknown): LedgerActor => {
  const actor = isRecord(value) ? value : {};
  return {
    host: str(actor.host) ?? "unknown",
    session: str(actor.session),
    agentId: str(actor.agentId),
  };
};

export type LedgerRead = {
  path: string;
  rows: ReadRow[];
  skipped: number;
  /** Only when read with `{ integrity: true }` (hashing every line has a cost). */
  integrity: LedgerIntegrity | null;
};

/** readLedger of the ledger file at `file` (branch renames read in `cwd`). */
export function wholeRead(
  cwd: string,
  file: string,
  options: { integrity?: boolean },
): LedgerResult<LedgerRead> {
  let text = "";
  try {
    text = fs.readFileSync(file, "utf8");
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT")
      return {
        ok: true,
        value: {
          path: file,
          rows: [],
          skipped: 0,
          integrity: options.integrity ? { chained: 0, legacy: 0, unverified: [] } : null,
        },
      };
    return err("unavailable", `cannot read ${file}: ${(error as Error).message}`);
  }
  const rows: ReadRow[] = [];
  let skipped = 0;
  const integrity: LedgerIntegrity = { chained: 0, legacy: 0, unverified: [] };
  // Hashes of every earlier line; null stands for the start of the file.
  // Lock-free appenders racing on one file chain onto whatever line they saw
  // last, which can be dozens of lines back, so any earlier line is a valid
  // link. An edited row fails its own hash and breaks every link to it.
  const earlier = new Set<string | null>([null]);
  let chainStarted = false;
  const ids = new Set<string>();
  for (const raw of text.split("\n")) {
    const trimmed = raw.trim();
    if (!trimmed) continue;
    // Checked after this line is added: a row cannot name its own line.
    const linked = (prevHash: string | null): boolean => earlier.has(prevHash);
    if (options.integrity) earlier.add(sha256(trimmed));
    let parsed: unknown;
    try {
      parsed = JSON.parse(trimmed);
    } catch {
      skipped += 1;
      continue;
    }
    if (!isRecord(parsed) || !str(parsed.id) || !str(parsed.type) || !str(parsed.at)) {
      skipped += 1;
      continue;
    }
    let rowIntegrity: RowIntegrity | undefined = options.integrity ? "verified" : undefined;
    let reason: UnverifiedReason | null = null;
    if (!options.integrity) {
      // not verified on this read
    } else if (typeof parsed.rowHash === "string") {
      chainStarted = true;
      const { rowHash, ...body } = parsed;
      const prevHash = str(parsed.prevHash);
      if (chainHash(prevHash, JSON.stringify(body)) !== rowHash) reason = "hash_mismatch";
      else if (!linked(prevHash)) reason = "broken_link";
    } else if (chainStarted) reason = "unsigned";
    else rowIntegrity = "legacy";
    // A replayed copy of an earlier line hashes and links like the original.
    if (options.integrity && !reason && ids.has(parsed.id as string)) reason = "duplicate_id";
    if (options.integrity) ids.add(parsed.id as string);
    if (reason) rowIntegrity = "unverified";
    const pr = typeof parsed.pr === "number" && Number.isInteger(parsed.pr) ? parsed.pr : undefined;
    const row: ReadRow = {
      ...parsed,
      v: typeof parsed.v === "number" ? parsed.v : LEDGER_VERSION,
      id: parsed.id as string,
      at: parsed.at as string,
      type: parsed.type as string,
      actor: normalizeActor(parsed.actor),
      branch: str(parsed.branch),
      head: str(parsed.head),
      base: str(parsed.base),
      baseSha: str(parsed.baseSha),
      patchId: str(parsed.patchId),
      diffHash: str(parsed.diffHash),
      tree: str(parsed.tree),
      dirty: typeof parsed.dirty === "boolean" ? parsed.dirty : null,
      ...(pr === undefined ? {} : { pr }),
      ...(str(parsed.supersedes) ? { supersedes: parsed.supersedes as string } : {}),
      seq: rows.length + 1,
      superseded: false,
      supersedeIgnored: false,
      ...(rowIntegrity ? { integrity: rowIntegrity } : {}),
      ...(reason ? { integrityReason: reason } : {}),
    };
    rows.push(row);
    if (!options.integrity) continue;
    if (rowIntegrity === "verified") integrity.chained += 1;
    else if (rowIntegrity === "legacy") integrity.legacy += 1;
    else if (reason)
      integrity.unverified.push({
        seq: row.seq,
        id: row.id,
        type: row.type,
        branch: row.branch,
        reason,
      });
  }
  // Only a well-formed supersede link counts; anything else is ignored. A
  // link across branch names is checked against the renames (reflog read
  // only for such links, once per branch). An unverified row's link never
  // counts: a hand-appended row cannot retire another one (N13).
  const scopes = new Map<string, BranchScope>();
  const scopeOf = (branch: string): BranchScope => {
    let scope = scopes.get(branch);
    if (!scope) scopes.set(branch, (scope = branchScope(cwd, branch)));
    return scope;
  };
  const byId = new Map<string, ReadRow>();
  for (const row of rows) {
    const target = row.supersedes ? byId.get(row.supersedes) : undefined;
    if (
      target &&
      row.integrity !== "unverified" &&
      supersedeAllowed(row, target, renameAwareBranch(scopeOf, row.branch)) === null
    )
      target.superseded = true;
    else if (row.supersedes) row.supersedeIgnored = true;
    if (!byId.has(row.id)) byId.set(row.id, row);
  }
  return {
    ok: true,
    value: {
      path: file,
      rows,
      skipped,
      integrity: options.integrity ? integrity : null,
    },
  };
}
