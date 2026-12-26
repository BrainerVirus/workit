// Whether an agent may ask for a secret in the field (docs/specs/secret-field.md#the-setting).
import fs from "node:fs";
import path from "node:path";
import { configDir, editConfigFile } from "../core/config";
import { valueHere, withValue } from "../core/workspace-setting";

export const SECRET_FIELD_MODES = ["on", "off"] as const;
export type SecretFieldMode = (typeof SECRET_FIELD_MODES)[number];
export const isSecretFieldMode = (value: unknown): value is SecretFieldMode =>
  (SECRET_FIELD_MODES as readonly unknown[]).includes(value);

const file = (): string => path.join(configDir(), "config.json");

/** `on` when nobody set it; `off` when somebody set what cannot be read. */
export const secretFieldMode = (cwd: string): SecretFieldMode => {
  try {
    const { secretField } = JSON.parse(fs.readFileSync(file(), "utf8")) as {
      secretField?: unknown;
    };
    const mode = valueHere(secretField, cwd) ?? "on";
    return isSecretFieldMode(mode) ? mode : "off";
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === "ENOENT" ? "on" : "off";
  }
};

/** Keeps every other key, and throws when it cannot. */
export const writeSecretFieldMode = (mode: SecretFieldMode, workspace: string | null): void =>
  editConfigFile(file(), ({ raw, write }) => {
    const data = JSON.parse(raw ?? "{}") as Record<string, unknown>;
    const secretField = withValue(data.secretField, mode, workspace);
    write(`${JSON.stringify({ ...data, secretField }, null, 2)}\n`);
  });
