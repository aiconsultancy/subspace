import { useServices } from "@/app/services-context.ts";
import { evidenceEntryAfterSave } from "@/integrations/issues/evidence-cache.ts";
import { useIssueUploadList } from "@/integrations/issues/uploads.ts";
import {
  evidenceScreenshotPolicy,
  maxIssueEvidenceImages,
} from "@/lib/files/attachment-rules.ts";
import { usePendingIssueFiles } from "@/pages/issues/components/files/use-pending-issue-files.ts";

import type { RefObject } from "react";
import type { IssueEvidence } from "@/integrations/issues/types.ts";

function screenshotSpaces(ready: number, queued: number) {
  return Math.max(0, maxIssueEvidenceImages - ready - queued);
}

export function screenshotCapacityProblem(count: number, spaces: number) {
  if (count <= spaces) return null;

  return spaces === 1
    ? "Only 1 screenshot place is left. Remove staged screenshots to continue."
    : `Only ${spaces} screenshot places are left. Remove staged screenshots to continue.`;
}

/** Stages screenshots and checks their capacity against the latest ready and queued files. */
export function useEvidenceScreenshots(
  key: string,
  entry: IssueEvidence | undefined,
  form: RefObject<HTMLFormElement | null>,
  enabled: boolean,
) {
  const { queryClient } = useServices();

  const target =
    entry === undefined
      ? null
      : ({ kind: "evidence", key, evidenceId: entry.id } as const);

  const { uploads, entries } = useIssueUploadList(target);
  const ready = entry?.media.length ?? 0;
  const spaces = screenshotSpaces(ready, entries.length);

  const hasScreenshot =
    ready > 0 ||
    entries.some((upload) => upload.state === "sending" || upload.canRetry);

  const files = usePendingIssueFiles(enabled, {
    scope: "page",
    policy: evidenceScreenshotPolicy,
    filesInFields: form,
    limit: {
      spaces,
      message: `An evidence entry can have at most ${maxIssueEvidenceImages} screenshots.`,
    },
  });

  // The submit handler's render can be older than a completed save or refresh.
  function spacesAfterSave(saved: IssueEvidence) {
    const latest = evidenceEntryAfterSave(queryClient, key, saved);

    if (latest === null) return null;

    const queued = uploads.entries({
      key,
      kind: "evidence",
      evidenceId: saved.id,
    });

    return screenshotSpaces(latest.media.length, queued.length);
  }

  return { files, uploads, spaces, hasScreenshot, spacesAfterSave };
}
