import { useRef } from "react";

import { FileTiles } from "@/components/content/index.ts";
import { evidenceScreenshotFile } from "@/components/content/types.ts";
import { ConfirmDialog } from "@/components/patterns/ConfirmDialog.tsx";
import { Button } from "@/components/ui/button.tsx";
import { useRemoveIssueEvidenceImage } from "@/integrations/issues/mutations.ts";
import { UploadList } from "@/pages/issues/components/files/UploadList.tsx";
import { useTargetUploads } from "@/pages/issues/components/files/use-target-uploads.ts";

import { EvidenceRemovalProblem } from "./EvidenceRemovalProblem.tsx";
import {
  useEvidenceItemFocus,
  useIssueEvidenceRemoval,
} from "./use-issue-evidence-state.ts";

import type { RefObject } from "react";
import type {
  EvidenceIssue,
  IssueEvidence,
} from "./use-issue-evidence-state.ts";

interface IssueEvidenceGalleryProps {
  readonly issue: EvidenceIssue;
  readonly entry: IssueEvidence;
  readonly canEdit: boolean;
  readonly heading: RefObject<HTMLHeadingElement | null>;
  readonly editButton: RefObject<HTMLButtonElement | null>;
}

/** One entry's screenshot tiles and upload progress. */
export function IssueEvidenceGallery({
  issue,
  entry,
  canEdit,
  heading,
  editButton,
}: IssueEvidenceGalleryProps) {
  const uploads = useTargetUploads({
    key: issue.id,
    kind: "evidence",
    evidenceId: entry.id,
  });

  const removeButtons = useRef(new Map<string, HTMLButtonElement>());
  const mutation = useRemoveIssueEvidenceImage(issue, entry.id);
  const ids = entry.media.map(({ id }) => id);

  function focusAfterRemoval(neighbours: readonly string[]) {
    const next = neighbours
      .map((id) => removeButtons.current.get(id))
      .find((button) => button?.disabled === false);

    const edit = editButton.current;

    (next ?? (edit?.disabled === false ? edit : heading.current))?.focus();
  }

  const itemFocus = useEvidenceItemFocus(ids, focusAfterRemoval);

  const removal = useIssueEvidenceRemoval<IssueEvidence["media"][number]>({
    successMessage: "Screenshot removed.",
    canRemove: ({ id }) => canEdit && ids.includes(id),
    focusFallback: focusAfterRemoval,
  });

  return (
    <>
      <FileTiles
        label="Screenshots"
        viewerFallback={heading}
        tileFocus={(index) => {
          const id = ids[index];

          return id === undefined ? undefined : itemFocus(id);
        }}
        tiles={entry.media.map((image) => ({
          file: evidenceScreenshotFile(image),
          action: canEdit ? (
            <Button
              ref={(button) => {
                if (button === null) removeButtons.current.delete(image.id);
                else removeButtons.current.set(image.id, button);
              }}
              variant="ghost"
              size="xs"
              className="self-start"
              aria-label={`Remove ${image.fileName}`}
              onClick={(event) => {
                removal.open(image, event.currentTarget, ids);
              }}
            >
              Remove
            </Button>
          ) : undefined,
        }))}
      />
      <ConfirmDialog
        open={removal.selection !== null}
        busy={removal.busy}
        question="Remove screenshot?"
        description={
          <>“{removal.selection?.fileName}” will be permanently removed.</>
        }
        cancel="Cancel"
        confirm="Remove screenshot"
        onCancel={removal.handleDismiss}
        onConfirm={(event) => {
          event.preventDefault();

          void removal.remove(async ({ id }) =>
            mutation.mutateAsync({ mediaId: id }),
          );
        }}
        onCloseAutoFocus={removal.handleRestoreFocus}
      >
        <EvidenceRemovalProblem message={removal.problem} />
      </ConfirmDialog>
      <UploadList
        label="Screenshots being added"
        entries={uploads.entries}
        onDismiss={uploads.handleDismiss}
        onRetry={canEdit ? uploads.handleRetry : undefined}
      />
    </>
  );
}
