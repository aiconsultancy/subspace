/**
 * Where the session's upload queue sends each kind of target, and how the
 * page learns of a file once it has landed.
 */
import { uploadProjectAttachment } from "@/integrations/projects/api.ts";
import { projectKeys } from "@/integrations/projects/keys.ts";

import { uploadAttachment, uploadIssueEvidenceImage } from "./api.ts";
import {
  evidenceImageWasRemoved,
  refreshIssueEvidenceAfterWrite,
  updateIssueEvidence,
} from "./evidence-cache.ts";
import { issueKeys } from "./keys.ts";

import type { IssueEvidence, IssueUploadTarget } from "./types.ts";
import type { Services } from "@/app/services.ts";
import type { UploadProgress } from "@/lib/api/progress-fetch.ts";
import type { CheckedFile } from "@/lib/files/attachment-rules.ts";

/**
 * Sends one file. Once it lands, the returned step updates the page; the
 * queue skips that step when the file was dismissed meanwhile.
 */
export type UploadDestination = (
  file: CheckedFile,
  progress: UploadProgress,
) => Promise<() => void | Promise<void>>;

type EvidenceTarget = Extract<IssueUploadTarget, { kind: "evidence" }>;

function evidenceDestination(
  services: Services,
  { key, evidenceId }: EvidenceTarget,
): UploadDestination {
  const { api, queryClient } = services;

  const settle = (image: IssueEvidence["media"][number]) => {
    // A newer list read may already have seen this image and its removal.
    if (!evidenceImageWasRemoved(queryClient, key, image.id))
      updateIssueEvidence(services, key, (entries) =>
        entries.map((entry) =>
          entry.id === evidenceId &&
          !entry.media.some(({ id }) => id === image.id)
            ? { ...entry, media: [...entry.media, image] }
            : entry,
        ),
      );

    // The queue can clear progress while the list refreshes.
    void refreshIssueEvidenceAfterWrite(queryClient, key);
  };

  return async (file, progress) => {
    const image = await uploadIssueEvidenceImage(
      api,
      key,
      evidenceId,
      file,
      progress,
    );

    return () => {
      settle(image);
    };
  };
}

/** The queue's sender for a target: an issue's files, an evidence entry or a project's files. */
export function destinationFor(
  services: Services,
  target: IssueUploadTarget,
): UploadDestination {
  const { api, queryClient } = services;

  switch (target.kind) {
    case "evidence": {
      return evidenceDestination(services, target);
    }

    case "project": {
      return async (file, progress) => {
        await uploadProjectAttachment(api, target.key, file, progress);

        return async () =>
          queryClient.invalidateQueries({
            queryKey: projectKeys.attachments(target.key),
          });
      };
    }

    case "attachment": {
      return async (file, progress) => {
        await uploadAttachment(api, target.key, file, progress);

        return async () =>
          queryClient.invalidateQueries({
            queryKey: issueKeys.attachments(target.key),
          });
      };
    }
  }
}
