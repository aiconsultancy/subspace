/**
 * Where the session's upload queue sends each kind of target, and how the
 * page learns of a file once it has landed.
 */
import { uploadProjectAttachment } from "@/integrations/projects/api.ts";
import { projectKeys } from "@/integrations/projects/keys.ts";

import { uploadAttachment, uploadIssueEvidenceImage } from "./api.ts";
import {
  applyEvidenceMedia,
  refreshIssueEvidenceAfterWrite,
} from "./evidence-cache.ts";
import { issueKeys } from "./keys.ts";

import type { EvidenceUploadJob } from "./evidence-uploads.ts";
import type { IssueUploadTarget } from "./types.ts";
import type { Services } from "@/app/services.ts";
import type { UploadProgress } from "@/lib/api/progress-fetch.ts";
import type { CheckedFile } from "@/lib/files/attachment-rules.ts";

/**
 * Sends one file. Once it lands, the returned step updates the page; the
 * queue skips that step when the file was dismissed meanwhile.
 */
export type UploadDestination = (
  progress: UploadProgress,
) => Promise<() => void | Promise<void>>;

export type UploadJob =
  | EvidenceUploadJob
  | (Exclude<IssueUploadTarget, { kind: "evidence" }> & {
      readonly file: CheckedFile;
    });

/** The queue's sender for a target: an issue's files, an evidence entry or a project's files. */
export function destinationFor(
  services: Services,
  job: UploadJob,
): UploadDestination {
  const { api, queryClient } = services;
  const { key, file } = job;

  switch (job.kind) {
    case "evidence": {
      const { evidenceId, idempotencyKey, issueIdentifier } = job;

      return async (progress) => {
        const snapshot = await uploadIssueEvidenceImage(
          api,
          key,
          evidenceId,
          file,
          progress,
          idempotencyKey,
        );

        return () => {
          applyEvidenceMedia(services, key, evidenceId, snapshot);
          void refreshIssueEvidenceAfterWrite(
            queryClient,
            key,
            issueIdentifier,
          );
        };
      };
    }

    case "project": {
      return async (progress) => {
        await uploadProjectAttachment(api, key, file, progress);

        return async () =>
          queryClient.invalidateQueries({
            queryKey: projectKeys.attachments(key),
          });
      };
    }

    case "attachment": {
      return async (progress) => {
        await uploadAttachment(api, key, file, progress);

        return async () =>
          queryClient.invalidateQueries({
            queryKey: issueKeys.attachments(key),
          });
      };
    }
  }
}
