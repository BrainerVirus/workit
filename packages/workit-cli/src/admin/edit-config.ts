// editConfigFile for the files setup, upgrade and uninstall change: it puts a
// new file in the place of the old one, so the owner and group go back on it.
import {
  editConfigFile as editLocked,
  type OpenConfigFile,
} from "@workit-dev/core/src/core/config";
import { keepingOwner } from "./guarded-fs";

export const editConfigFile = <T>(file: string, edit: (open: OpenConfigFile) => T): T =>
  editLocked(file, ({ raw, write }) =>
    edit({
      raw,
      write: (content, backup) => keepingOwner(file, () => write(content, backup)),
    }),
  );
