// Whether an agent may ask for a secret in the hidden field (docs/specs/secret-field.md#the-setting).
import fs from "node:fs";
import path from "node:path";
import { configDir } from "../config";

export const SECRET_FIELD_MODES = ["on", "off"] as const;

/** On when nobody set it; off when somebody set what cannot be read. */
export const secretFieldOn = (): boolean => {
  try {
    const { secretField = "on" } = JSON.parse(
      fs.readFileSync(path.join(configDir(), "config.json"), "utf8"),
    ) as { secretField?: unknown };
    return secretField === "on";
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === "ENOENT";
  }
};
