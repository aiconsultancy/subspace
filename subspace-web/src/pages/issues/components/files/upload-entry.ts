/**
 * Files on their way to an issue, as lists show them: chosen (in the New
 * issue form), being sent, or failed with the reason. The attachment rules
 * are checked as a file joins a list, so a person learns at once why one
 * cannot be added.
 */
import { checkAttachment } from "@/lib/files/attachment-rules.ts";

/** A file the attachment rules take, with the type to send it as. */
export interface CheckedFile {
  readonly file: File;
  readonly type: string;
}

export type UploadEntry = {
  readonly id: number;
  readonly name: string;
  readonly size: number;
} & (
  | { readonly state: "chosen" }
  | {
      readonly state: "sending";
      /** 0 to 100. */
      readonly percent: number;
    }
  | {
      readonly state: "failed";
      readonly problem: string;
      /** Sending it again may work (no answer, or the API failed). */
      readonly canRetry: boolean;
    }
);

let lastId = 0;

/** A new entry's id, unique in the page. */
export function nextEntryId() {
  lastId += 1;

  return lastId;
}

/**
 * A file joining a list: its entry, and the file to send when the rules
 * take it. A refused file's entry says why; `accepted` is the state of one
 * they take.
 */
export function enterFile(
  file: File,
  accepted: "chosen" | "sending",
): { readonly entry: UploadEntry; readonly checked: CheckedFile | null } {
  const check = checkAttachment(file);
  const named = { id: nextEntryId(), name: file.name, size: file.size };

  if (!check.accepted)
    return {
      entry: {
        ...named,
        state: "failed",
        problem: check.refusal,
        canRetry: false,
      },
      checked: null,
    };

  const checked = { file, type: check.type };

  return accepted === "chosen"
    ? { entry: { ...named, state: "chosen" }, checked }
    : { entry: { ...named, state: "sending", percent: 0 }, checked };
}
