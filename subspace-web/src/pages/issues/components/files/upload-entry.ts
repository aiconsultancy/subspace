/**
 * Files on their way to an issue, as lists show them: chosen (in the New
 * issue form), refused by the attachment rules, being sent, or failed. The
 * rules are checked as a file joins a list, so a person learns at once why
 * one cannot be added.
 */
import { nextUploadId } from "@/integrations/issues/uploads.ts";
import { checkAttachment } from "@/lib/files/attachment-rules.ts";

import type { IssueUpload } from "@/integrations/issues/uploads.ts";
import type { CheckedFile } from "@/lib/files/attachment-rules.ts";

interface Named {
  readonly id: number;
  readonly name: string;
  readonly size: number;
}

export type UploadEntry =
  | IssueUpload
  | (Named & { readonly state: "chosen" })
  | (Named & { readonly state: "refused"; readonly refusal: string });

/**
 * A file joining a list: its entry, chosen or refused with why, and the
 * file to send when the rules take it.
 */
export function chooseFile(file: File): {
  readonly entry: UploadEntry;
  readonly checked: CheckedFile | null;
} {
  const check = checkAttachment(file);
  const named = { id: nextUploadId(), name: file.name, size: file.size };

  return check.accepted
    ? {
        entry: { ...named, state: "chosen" },
        checked: { file, type: check.type },
      }
    : {
        entry: { ...named, state: "refused", refusal: check.refusal },
        checked: null,
      };
}
