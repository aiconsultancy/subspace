import type { IssueUploadTarget } from "./types.ts";
import type { CheckedFile } from "@/lib/files/attachment-rules.ts";

/** A queued screenshot owns its key for the lifetime of the attempt. */
export type EvidenceUploadJob = Extract<
  IssueUploadTarget,
  { kind: "evidence" }
> & {
  readonly file: CheckedFile;
  readonly idempotencyKey: string;
};
