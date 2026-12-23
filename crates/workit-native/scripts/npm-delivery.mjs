// Installs a built workit-native the way esbuild ships its binary (a wrapper
// package with one optional dependency per platform) into a temp directory,
// from local tarballs, and prints as JSON what each system does with it.
// Usage: node npm-delivery.mjs <binary>. The facts it found: docs/agents/native.md.
import { spawnSync } from "node:child_process";
import {
  chmodSync,
  copyFileSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  statSync,
  truncateSync,
  writeFileSync,
} from "node:fs";
import os from "node:os";
import path from "node:path";

const windows = process.platform === "win32";
const exe = windows ? "workit-native.exe" : "workit-native";
const binary = path.resolve(process.argv[2] ?? "");
const root = mkdtempSync(path.join(os.tmpdir(), "workit-npm-"));

/** Runs a program; what it printed, or how it failed. */
const run = (command, args, options = {}) => {
  const done = spawnSync(command, args, { encoding: "utf8", timeout: 120_000, ...options });
  if (done.error) return { failed: done.error.code ?? String(done.error) };
  if (done.status !== 0)
    return { exit: done.status, signal: done.signal, stderr: done.stderr.trim().slice(0, 300) };
  return { output: (done.stdout + done.stderr).trim() };
};

/** npm with its own cache and config, so nothing of the machine's user is read. */
const npm = (args, cwd) => {
  const isolated = [
    `--cache=${path.join(root, "cache")}`,
    `--userconfig=${path.join(root, "npmrc")}`,
  ];
  const flags = ["--offline", "--no-audit", "--no-fund", "--ignore-scripts", ...isolated];
  // npm is npm.cmd on Windows, which only a shell starts.
  const done = run("npm", [...args, ...flags], { cwd, shell: windows });
  if (done.output === undefined) throw new Error(`npm ${args[0]}: ${JSON.stringify(done)}`);
  return done.output;
};

/** Packs one package and returns its tarball. */
const pack = (name, manifest, file) => {
  const dir = path.join(root, name);
  mkdirSync(path.join(dir, "bin"), { recursive: true });
  writeFileSync(
    path.join(dir, "package.json"),
    JSON.stringify({ name, version: "0.0.1", license: "MIT", ...manifest }),
  );
  if (file) {
    copyFileSync(file, path.join(dir, "bin", exe));
    chmodSync(path.join(dir, "bin", exe), 0o755);
  }
  npm(["pack"], dir);
  return path.join(dir, `${name}-0.0.1.tgz`);
};

const facts = { platform: process.platform, arch: process.arch };
try {
  const mine = pack("probe-mine", { os: [process.platform], cpu: [process.arch] }, binary);
  const other = pack("probe-other", { os: ["aix"], cpu: ["ppc64"] }, binary);
  const wrapper = pack("probe-wrapper", {
    optionalDependencies: { "probe-mine": `file:${mine}`, "probe-other": `file:${other}` },
  });
  facts.tarball_bytes = statSync(mine).size;

  /** Installs the wrapper into a new project; the path the binary should have. */
  const install = (project, ...flags) => {
    const dir = path.join(root, project);
    mkdirSync(dir);
    writeFileSync(path.join(dir, "package.json"), JSON.stringify({ name: project, private: true }));
    npm(["install", wrapper, ...flags], dir);
    return path.join(dir, "node_modules", "probe-mine", "bin", exe);
  };

  const without = install("without-optional", "--omit=optional");
  facts.omit_optional = { installed: existsSync(without), start: run(without, ["--version"]) };

  const installed = install("default");
  const others = path.join(root, "default", "node_modules", "probe-other");
  facts.default = {
    installed: existsSync(installed),
    other_platform_installed: existsSync(others),
    same_bytes: readFileSync(installed).equals(readFileSync(binary)),
    start: run(installed, ["--version"]),
  };
  if (!windows) facts.default.mode = (statSync(installed).mode & 0o777).toString(8);

  // A copy that this process never ran, cut in half.
  const cut = path.join(root, `cut-${exe}`);
  copyFileSync(installed, cut);
  truncateSync(cut, Math.floor(statSync(cut).size / 2));
  facts.truncated = run(cut, ["--version"]);

  if (process.platform === "darwin") {
    facts.attributes = run("xattr", ["-l", installed]);
    facts.signature = run("codesign", ["-dv", installed]);
    facts.gatekeeper_status = run("spctl", ["--status"]);
    facts.gatekeeper = run("spctl", ["--assess", "--type", "execute", "-vv", installed]);
    // The same file as a browser would leave it.
    const downloaded = path.join(root, "downloaded");
    copyFileSync(installed, downloaded);
    const quarantine = "0083;00000000;Browser;";
    run("xattr", ["-w", "com.apple.quarantine", quarantine, downloaded]);
    facts.quarantined = run(downloaded, ["--version"], { timeout: 20_000 });
  }

  if (windows) {
    const shell = (script) => run("powershell", ["-NoProfile", "-Command", script]);
    facts.streams = shell(`(Get-Item -LiteralPath '${installed}' -Stream *).Stream -join ' '`);
    facts.signature = shell(`(Get-AuthenticodeSignature -LiteralPath '${installed}').Status`);
    facts.defender_real_time = shell("(Get-MpComputerStatus).RealTimeProtectionEnabled");
    // The same file as a browser would leave it.
    const downloaded = path.join(root, "downloaded.exe");
    copyFileSync(installed, downloaded);
    writeFileSync(`${downloaded}:Zone.Identifier`, "[ZoneTransfer]\r\nZoneId=3\r\n");
    facts.marked_as_download = run(downloaded, ["--version"]);
    // One command name for every system: does `workit-native`, a POSIX script,
    // hide the `workit-native.exe` beside it?
    const bare = installed.slice(0, -".exe".length);
    const lookup = () => ({
      node: run(bare, ["--version"]),
      cmd: run("cmd", ["/d", "/c", bare, "--version"]),
      powershell: shell(`& '${bare}' --version`),
      git_bash: run("C:\\Program Files\\Git\\bin\\bash.exe", ["-c", '"$0" --version', bare]),
    });
    facts.without_extension = lookup();
    writeFileSync(bare, "#!/bin/sh\necho the script ran\n");
    facts.without_extension_beside_a_script = lookup();
  }

  console.log(JSON.stringify(facts, null, 2));
  if (!facts.default.start.output?.startsWith("workit-native ")) process.exitCode = 1;
} finally {
  rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
}
