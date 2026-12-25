import type { Dispatch } from "react";
import type { HostDetection, HostId } from "../admin/detect-hosts";
import type { WizardAction, WizardDraft } from "../wizard-state";

export type ScreenProps = {
  draft: WizardDraft;
  dispatch: Dispatch<WizardAction>;
  // Optional so sub-screens that never read it (branch policy, base path)
  // keep their call sites unchanged; Screen defaults it when absent.
  detection?: Record<HostId, HostDetection>;
  /** What Apply does for the `workit` command, as its first row; none when nothing. */
  cliLine?: string;
  onSearchQueryChange?: (query: string) => void;
};
