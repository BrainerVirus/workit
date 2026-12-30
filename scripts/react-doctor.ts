#!/usr/bin/env bun
// `bun run doctor`: runs the pinned react-doctor on the CLI UI and prints one
// unambiguous result line. The raw CLI appends "React Doctor is not installed in
// this project" (an install prompt for agents) even after a clean scan, which
// made agents report the gate as not run; this wrapper reads its --json report
// instead. Exit code: non-zero on any warning or error, as `--blocking warning`.
import path from "node:path";

const root = path.resolve(import.meta.dir, "..");
const target = process.argv[2] ?? "packages/workit-cli/src";
/** A scan takes seconds; past this it hangs and the gate fails. */
const SCAN_MS = 300_000;

type Diagnostic = {
  filePath: string;
  line?: number;
  rule: string;
  severity: string;
  message: string;
};
type Report = {
  ok: boolean;
  diagnostics: Diagnostic[];
  summary: { totalDiagnosticCount: number };
  projects: { scannedFileCount: number }[];
  error?: { message?: string } | null;
};

const cli = Bun.fileURLToPath(import.meta.resolve("react-doctor"));
const flags = ["-y", "--no-telemetry", "--blocking", "warning", "--json"];
const run = Bun.spawn([process.execPath, cli, ...flags, target], {
  cwd: root,
  stdin: "ignore",
  stdout: "pipe",
  stderr: "pipe",
  timeout: SCAN_MS,
  killSignal: "SIGKILL",
});
const stderr = run.stderr.text();

// On Bun, react-doctor 0.9.23 stays open for 30 s after it printed its report
// (an idle worker of its own), so the report ends the scan, not the exit.
let stdout = "";
let report: Report | undefined;
for await (const chunk of run.stdout.pipeThrough(new TextDecoderStream())) {
  stdout += chunk;
  try {
    report = JSON.parse(stdout) as Report;
    break;
  } catch {
    // not whole yet
  }
}
if (report) run.kill("SIGKILL");
await run.exited;

if (!report || report.error || !report.ok) {
  process.stderr.write(`${await stderr}${report?.error?.message ?? stdout.slice(0, 2000)}\n`);
  console.log("react-doctor: FAILED to scan (no report), gate not passed");
  process.exit(run.exitCode || 1);
}

for (const d of report.diagnostics) {
  console.log(`${d.severity} ${d.filePath}:${d.line ?? 0} ${d.rule}: ${d.message}`);
}
const files = report.projects.reduce((n, p) => n + p.scannedFileCount, 0);
const issues = report.summary.totalDiagnosticCount;
console.log(`react-doctor: scanned ${files} files, ${issues} issues`);
process.exit(issues > 0 ? 1 : 0);
