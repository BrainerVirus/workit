// The second value of Codex's trust in a plugin's hook, since October 2026 (openai/codex #54619):
// a hash over every file of the plugin, so each new version has to be trusted again.
import { createHash } from "node:crypto";
import { lstatSync, readdirSync, readFileSync, realpathSync } from "node:fs";
import path from "node:path";

/** `plugin_content_hash` of codex-rs/hooks plugin_fingerprint.rs; null where Codex makes none. */
export const codexContentHash = (root: string): string | null => {
  const hash = createHash("sha256").update("codex-plugin-bundle-v1");
  const size = (bytes: number): Buffer => {
    const buffer = Buffer.alloc(8);
    buffer.writeBigUInt64LE(BigInt(bytes));
    return buffer;
  };
  const add = (relative: string): void => {
    const base = path.basename(relative);
    if (base === "__pycache__" || base === ".venv" || /\.(?:pyc|egg-info)$/.test(base)) return;
    const name = Buffer.from(relative);
    hash.update(size(name.length)).update(name);
    const file = path.join(root, relative);
    const stat = lstatSync(file);
    if (stat.isDirectory()) {
      hash.update("directory");
      const entries = readdirSync(file).map((entry) => Buffer.from(entry));
      for (const entry of entries.toSorted((a, b) => Buffer.compare(a, b)))
        add(path.join(relative, entry.toString()));
    } else if (stat.isFile()) {
      const bytes = readFileSync(file);
      hash.update("file").update(size(bytes.length)).update(bytes);
    } else throw new Error(`neither a file nor a folder: ${file}`);
  };
  try {
    add("");
  } catch {
    return null;
  }
  return `sha256:${hash.digest("hex")}`;
};

/**
 * What a trust without the second value is compared with (plugin_trust.rs): the plugin as this
 * Codex first ran it, kept beside config.toml. Null when it has not run it, or is an older Codex.
 */
export const codexTrustBaseline = (configFile: string, pluginId: string): string | null => {
  const files = [configFile];
  try {
    // Codex resolves the links of a $CODEX_HOME.
    files.push(path.join(realpathSync(path.dirname(configFile)), path.basename(configFile)));
  } catch {
    // No Codex home.
  }
  for (const file of files) {
    const identity = createHash("sha256");
    for (const part of [file, pluginId].map((text) => Buffer.from(text))) {
      const size = Buffer.alloc(8);
      size.writeBigUInt64LE(BigInt(part.length));
      identity.update(size).update(part);
    }
    try {
      const kept = path.join(path.dirname(file), ".hook-trust", identity.digest("hex"));
      return readFileSync(kept, "utf8");
    } catch {
      // None under this name.
    }
  }
  return null;
};
