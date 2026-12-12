import { useEffect } from "react";

import { holdPreviews } from "./preview-store.ts";

/** Holds issue previews back while `active`, and releases them when it ends or unmounts. */
export function usePreviewHold(active: boolean) {
  useEffect(() => (active ? holdPreviews() : undefined), [active]);
}
