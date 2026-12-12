import { useServices } from "@/app/services-context.ts";
import { issueKeys } from "@/integrations/issues/keys.ts";
import { useIssueUploadList } from "@/integrations/issues/uploads.ts";
import {
  evidenceScreenshotPolicy,
  maxIssueEvidenceImages,
} from "@/lib/files/attachment-rules.ts";
import { formatFileSize } from "@/lib/files/file-kind.ts";
import { usePendingIssueFiles } from "@/pages/issues/components/files/use-pending-issue-files.ts";

import type { RefObject } from "react";
import type { IssueEvidence } from "@/integrations/issues/types.ts";

const screenshotSize = formatFileSize(
  evidenceScreenshotPolicy.maxBytes,
).replace(".0 MB", " MB");

export const screenshotHint = `Or drop images here, or paste a screenshot. ${evidenceScreenshotPolicy.kindsLabel}, up to ${screenshotSize} each.`;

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

  const files = usePendingIssueFiles(enabled, {
    scope: "page",
    policy: evidenceScreenshotPolicy,
    filesInFields: form,
    limit: {
      spaces:
        maxIssueEvidenceImages - (entry?.media.length ?? 0) - entries.length,
      message: `An evidence entry can have at most ${maxIssueEvidenceImages} screenshots.`,
    },
  });

  function checkAtSave() {
    const currentEntries = queryClient.getQueryData<readonly IssueEvidence[]>(
      issueKeys.issueEvidence(key),
    );

    const latest =
      currentEntries === undefined
        ? entry
        : currentEntries.find(({ id }) => id === entry?.id);

    const queued = target === null ? [] : uploads.entries(target);
    const ready = latest?.media.length ?? 0;

    return {
      entryGone: entry !== undefined && latest === undefined,
      spaces: Math.max(0, maxIssueEvidenceImages - ready - queued.length),
      hasScreenshot:
        ready > 0 ||
        queued.some((upload) => upload.state === "sending" || upload.canRetry),
    };
  }

  return { files, uploads, checkAtSave };
}
