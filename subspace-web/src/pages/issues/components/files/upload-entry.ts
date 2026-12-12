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
export function chooseFile(
  file: File,
  {
    imagesOnly = false,
    limitProblem,
  }: {
    readonly imagesOnly?: boolean;
    readonly limitProblem?: string | undefined;
  } = {},
): {
  readonly entry: UploadEntry;
  readonly checked: CheckedFile | null;
} {
  const check = checkAttachment(file, { imagesOnly });
  const named = { id: nextUploadId(), name: file.name, size: file.size };

  const result =
    check.accepted && limitProblem !== undefined
      ? { accepted: false as const, refusal: limitProblem }
      : check;

  return result.accepted
    ? {
        entry: { ...named, state: "chosen" },
        checked: { file, type: result.type },
      }
    : {
        entry: { ...named, state: "refused", refusal: result.refusal },
        checked: null,
      };
}
