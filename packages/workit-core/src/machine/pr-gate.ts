// Selective PR concurrency/state-machine advisory (#1139).
// Stays 100% silent (0 ms) on ordinary PRs; surfaces an actionable note only
// when the diff touches a `.workit/machines.json` source OR scores >= 2 on an
// unmodeled concurrency/state-machine file.
import { concurrencyDiffSignals, type ConcurrencyDiffReading } from "../core/policy/signals";
import { diffNumstat, diffRaw, readBlobs, worktreeTop } from "../git/rev";
import { loadMachinesManifest, MACHINES_MANIFEST_PATH, machinesForFiles } from "./manifest";
import type { MachineFamily } from "./scan";

const TEST_OR_DOC =
  /(?:^|\/)(?:test|tests|__tests__|fixtures)\/|\.(?:test|spec)\.[^/]+$|_test\.[^/]+$|\.(?:md|mdx|rst|adoc|json|lock|ya?ml|toml|tla\.ts)$/iu;
const ABSENT = /^0+$/u;
const REGULAR = new Set(["100644", "100755"]);
const HOTSPOT_THRESHOLD = 2;

export type AffectedModelNote = {
  id: string;
  file: string;
  matchedFiles: string[];
};

export type UnmodeledHotspotNote = {
  file: string;
  score: number;
  families: MachineFamily[];
};

export type PrMachineAdvisory = {
  affectedModels: AffectedModelNote[];
  unmodeledHotspots: UnmodeledHotspotNote[];
  lines: string[];
};

const toPosix = (file: string): string => file.replaceAll("\\", "/").replace(/^\.\//u, "");

/**
 * Evaluates a PR's diff (`fork..HEAD`) for modeled sources and unmodeled
 * concurrency/state-machine hotspots. Returns `null` when nothing fires so
 * ordinary PRs see zero noise.
 */
export function prMachineAdvisory(cwd: string, fork: string | null): PrMachineAdvisory | null {
  if (!fork) return null;
  const repoRoot = worktreeTop(cwd);
  if (!repoRoot) return null;
  const stats = diffNumstat(repoRoot, fork, "HEAD");
  if (!stats || stats.length === 0) return null;

  const changedPaths = stats.map((entry) => toPosix(entry.path));
  const loaded = loadMachinesManifest(repoRoot);
  const manifest = loaded.ok ? loaded.manifest : null;

  const affectedModels: AffectedModelNote[] = [];
  const coveredFiles = new Set<string>();
  if (manifest) {
    const matched = machinesForFiles(manifest, changedPaths);
    const changedSet = new Set(changedPaths);
    for (const model of matched) {
      const matchedFiles = [
        ...(changedSet.has(model.file) ? [model.file] : []),
        ...model.sources.filter((src) => changedSet.has(toPosix(src))),
        ...(changedSet.has(MACHINES_MANIFEST_PATH) ? [MACHINES_MANIFEST_PATH] : []),
      ];
      affectedModels.push({ id: model.id, file: model.file, matchedFiles });
      for (const src of model.sources) coveredFiles.add(toPosix(src));
      coveredFiles.add(toPosix(model.file));
    }
  }

  const candidatePaths = changedPaths.filter(
    (file) => !coveredFiles.has(file) && !TEST_OR_DOC.test(file),
  );
  const unmodeledHotspots: UnmodeledHotspotNote[] = [];

  if (candidatePaths.length > 0) {
    const candidateSet = new Set(candidatePaths);
    const raw = diffRaw(repoRoot, fork, "HEAD");
    if (raw) {
      const entries = raw.filter(
        (entry) =>
          candidateSet.has(toPosix(entry.path)) &&
          (REGULAR.has(entry.oldMode) || ABSENT.test(entry.oldMode)) &&
          (REGULAR.has(entry.newMode) || ABSENT.test(entry.newMode)),
      );
      const blobIds = entries
        .flatMap((entry) => [entry.oldBlob, entry.newBlob])
        .filter((id) => !ABSENT.test(id));
      const blobs = blobIds.length > 0 ? readBlobs(repoRoot, blobIds) : new Map<string, Buffer>();
      if (blobs) {
        for (const entry of entries) {
          const beforeBuf = ABSENT.test(entry.oldMode) ? null : blobs.get(entry.oldBlob);
          const afterBuf = ABSENT.test(entry.newMode) ? null : blobs.get(entry.newBlob);
          if (afterBuf === undefined) continue;
          if (beforeBuf?.includes(0) || afterBuf?.includes(0)) continue;
          const before = beforeBuf ? beforeBuf.toString("utf8") : "";
          const after = afterBuf ? afterBuf.toString("utf8") : "";
          const reading: ConcurrencyDiffReading = concurrencyDiffSignals(
            toPosix(entry.path),
            before,
            after,
          );
          if (!reading.unread && reading.score >= HOTSPOT_THRESHOLD) {
            unmodeledHotspots.push({
              file: toPosix(entry.path),
              score: reading.score,
              families: reading.families,
            });
          }
        }
      }
    }
  }

  if (affectedModels.length === 0 && unmodeledHotspots.length === 0) return null;

  unmodeledHotspots.sort((a, b) => b.score - a.score || a.file.localeCompare(b.file));
  const lines: string[] = [];
  if (affectedModels.length > 0) {
    const names = affectedModels.map((model) => model.id).join(", ");
    const matched = [...new Set(affectedModels.flatMap((model) => model.matchedFiles))].slice(0, 3);
    const files = matched.length > 0 ? matched : [MACHINES_MANIFEST_PATH];
    lines.push(
      `machine: touches modeled source (${files.join(", ")}) for ${names}; run \`workit machine check --changed\``,
    );
  }
  if (unmodeledHotspots.length > 0) {
    const top = unmodeledHotspots[0];
    const extra = unmodeledHotspots.length > 1 ? ` (+${unmodeledHotspots.length - 1} more)` : "";
    lines.push(
      `machine: unmodeled concurrency/state-machine changes in ${top.file}${extra} (score ${top.score}: ${top.families.join(", ")}); run \`workit machine scan ${top.file}\``,
    );
  }
  return { affectedModels, unmodeledHotspots, lines };
}
