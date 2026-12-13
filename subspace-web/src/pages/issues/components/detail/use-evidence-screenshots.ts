import { useServices } from "@/app/services-context.ts";
import { evidenceEntryAfterSave } from "@/integrations/issues/evidence-cache.ts";
import { useIssueUploadList } from "@/integrations/issues/uploads.ts";
import {
  evidenceScreenshotPolicy,
  maxIssueEvidenceImages,
} from "@/lib/files/attachment-rules.ts";
import { usePendingIssueFiles } from "@/pages/issues/components/files/use-pending-issue-files.ts";

import type { RefObject } from "react";
import type {
  EvidenceIssue,
  IssueEvidence,
  IssueEvidenceImage,
} from "@/integrations/issues/types.ts";
import type { IssueUpload } from "@/integrations/issues/uploads.ts";
import type { StagedFile } from "@/pages/issues/components/files/use-pending-issue-files.ts";

function screenshotSpaces(
  ready: readonly IssueEvidenceImage[],
  queued: readonly IssueUpload[],
) {
  const published = new Set(ready.map(({ idempotencyKey }) => idempotencyKey));

  // A failed upload that cannot be retried will never add a screenshot.
  const unpublished = queued.filter(
    (upload) =>
      (upload.state === "sending" || upload.canRetry) &&
      (upload.idempotencyKey === undefined ||
        !published.has(upload.idempotencyKey)),
  );

  return Math.max(
    0,
    maxIssueEvidenceImages - ready.length - unpublished.length,
  );
}

export function screenshotCapacityProblem(count: number, spaces: number) {
  if (count <= spaces) return null;

  return spaces === 1
    ? "Only 1 screenshot place is left. Remove staged screenshots to continue."
    : `Only ${spaces} screenshot places are left. Remove staged screenshots to continue.`;
}

/** Stages screenshots and checks their capacity against the latest ready and queued files. */
export function useEvidenceScreenshots(
  { id: key }: EvidenceIssue,
  entry: IssueEvidence | undefined,
  form: RefObject<HTMLFormElement | null>,
  enabled: boolean,
  initial: readonly StagedFile[] = [],
) {
  const { queryClient } = useServices();

  const target =
    entry === undefined
      ? null
      : ({ kind: "evidence", key, evidenceId: entry.id } as const);

  const { uploads, entries } = useIssueUploadList(target);
  const ready = entry?.media.length ?? 0;
  const spaces = screenshotSpaces(entry?.media ?? [], entries);

  const hasScreenshot =
    ready > 0 ||
    entries.some((upload) => upload.state === "sending" || upload.canRetry);

  const files = usePendingIssueFiles(enabled, {
    scope: "page",
    policy: evidenceScreenshotPolicy,
    filesInFields: form,
    initial,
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

    return screenshotSpaces(latest.media, queued);
  }

  return { files, uploads, spaces, hasScreenshot, spacesAfterSave };
}
