import { Suspense, lazy } from "react";

import type { IssuePreviewProps } from "./IssuePreview.tsx";

/* The preview loads the first time one opens. */
const IssuePreview = lazy(async () => {
  const module = await import("./IssuePreview.tsx");

  return { default: module.IssuePreview };
});

/** The issue preview, loaded on first use. */
export function PreviewFloat({
  owner,
  mode,
  issue,
  parent,
  anchor,
}: IssuePreviewProps) {
  return (
    <Suspense fallback={null}>
      <IssuePreview
        owner={owner}
        mode={mode}
        issue={issue}
        parent={parent}
        anchor={anchor}
      />
    </Suspense>
  );
}
