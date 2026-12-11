import { useRef, useState } from "react";

import { useUploadAttachment } from "@/integrations/issues/mutations.ts";
import { toApiError } from "@/lib/api/errors.ts";
import { writeProblem } from "@/lib/api/messages.ts";
import { attachmentRefusal } from "@/lib/files/attachment-rules.ts";

/** A file being added: sending (with how much has gone) or failed (with why). */
export type UploadEntry =
  | {
      readonly id: number;
      readonly name: string;
      readonly size: number;
      readonly state: "sending";
      /** 0 to 100. */
      readonly percent: number;
    }
  | {
      readonly id: number;
      readonly name: string;
      readonly size: number;
      readonly state: "failed";
      readonly problem: string;
    };

/** Why the API refused a file, in a sentence. */
function uploadProblem(error: unknown) {
  return writeProblem(toApiError(error), "file");
}

/**
 * The files being added to an issue. Each file is checked against the
 * API's limits, then sent at once, with its own progress; it leaves the
 * list when it lands (the issue's files have been read again by then).
 * A refused or failed file stays, saying why, until it is dismissed.
 */
export function useAttachmentUploads(issueKey: string) {
  const upload = useUploadAttachment(issueKey);
  const [entries, setEntries] = useState<readonly UploadEntry[]>([]);
  const lastId = useRef(0);

  const replace = (id: number, next: (entry: UploadEntry) => UploadEntry) => {
    setEntries((list) =>
      list.map((entry) => (entry.id === id ? next(entry) : entry)),
    );
  };

  const dismiss = (id: number) => {
    setEntries((list) => list.filter((entry) => entry.id !== id));
  };

  const fail = (id: number, problem: string) => {
    replace(id, (entry) => ({ ...entry, state: "failed", problem }));
  };

  const send = async (id: number, file: File) => {
    try {
      await upload.mutateAsync({
        file,
        onProgress: (sent, total) => {
          const percent = Math.round((sent / total) * 100);

          replace(id, (entry) =>
            entry.state === "sending" ? { ...entry, percent } : entry,
          );
        },
      });
      dismiss(id);
    } catch (error) {
      fail(id, uploadProblem(error));
    }
  };

  const add = (files: readonly File[]) => {
    const added = files.map((file) => {
      lastId.current += 1;

      return { id: lastId.current, file, refusal: attachmentRefusal(file) };
    });

    setEntries((list) => [
      ...list,
      ...added.map(({ id, file, refusal }): UploadEntry => {
        const named = { id, name: file.name, size: file.size };

        return refusal === null
          ? { ...named, state: "sending", percent: 0 }
          : { ...named, state: "failed", problem: refusal };
      }),
    ]);

    for (const { id, file, refusal } of added)
      if (refusal === null) void send(id, file);
  };

  return { entries, handleFiles: add, handleDismiss: dismiss };
}
