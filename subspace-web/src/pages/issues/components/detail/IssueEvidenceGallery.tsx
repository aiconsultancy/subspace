import { useRef, useState } from "react";

import { FileTiles } from "@/components/content/index.ts";
import { ConfirmDialog } from "@/components/patterns/ConfirmDialog.tsx";
import { Button } from "@/components/ui/button.tsx";
import { useRemoveIssueEvidenceImage } from "@/integrations/issues/mutations.ts";
import { UploadList } from "@/pages/issues/components/files/UploadList.tsx";
import { useTargetUploads } from "@/pages/issues/components/files/use-target-uploads.ts";

import {
  closeEvidenceRemoval,
  useEvidenceRemovalFocus,
  useIssueEvidenceRemoval,
} from "./use-issue-evidence-removal.ts";

import type { IssueEvidence } from "@/integrations/issues/types.ts";
import type { RefObject } from "react";
import type { EvidenceRemovalConfirmation } from "./use-issue-evidence-removal.ts";

interface IssueEvidenceGalleryProps {
  readonly issueKey: string;
  readonly entry: IssueEvidence;
  readonly canEdit: boolean;
  readonly heading: RefObject<HTMLHeadingElement | null>;
  readonly editButton: RefObject<HTMLButtonElement | null>;
}

interface ScreenshotConfirmation extends EvidenceRemovalConfirmation {
  readonly image: IssueEvidence["media"][number];
  readonly earlier: ReadonlySet<string>;
}

/** One entry's screenshot tiles and upload progress. */
export function IssueEvidenceGallery({
  issueKey,
  entry,
  canEdit,
  heading,
  editButton,
}: IssueEvidenceGalleryProps) {
  const uploads = useTargetUploads({
    key: issueKey,
    kind: "evidence",
    evidenceId: entry.id,
  });

  const [confirmation, setConfirmation] =
    useState<ScreenshotConfirmation | null>(null);

  const removeButtons = useRef(new Map<string, HTMLButtonElement>());
  const mutation = useRemoveIssueEvidenceImage(issueKey, entry.id);

  const { busy, problem, remove, setDismissed } =
    useIssueEvidenceRemoval("Screenshot removed");

  function dismiss() {
    if (confirmation?.status !== "open") return;

    setDismissed(true);
    setConfirmation((current) =>
      closeEvidenceRemoval(current, confirmation, "dismissed"),
    );
  }

  async function confirmRemoval(selected: ScreenshotConfirmation) {
    await remove(async () =>
      mutation.mutateAsync({
        mediaId: selected.targetId,
        onRemoved: () => {
          const openerHadFocus = document.activeElement === selected.opener;

          setConfirmation((current) =>
            closeEvidenceRemoval(current, selected, { openerHadFocus }),
          );
        },
      }),
    );
  }

  function focusAfterRemoval() {
    if (confirmation === null) return;

    const { image, earlier } = confirmation;
    const ids = entry.media.map(({ id }) => id);

    const neighbours = [
      ...ids.filter((id) => id !== image.id && !earlier.has(id)),
      ...ids.filter((id) => earlier.has(id)).toReversed(),
    ];

    const next = neighbours
      .map((id) => removeButtons.current.get(id))
      .find((button) => button?.disabled === false);

    const edit = editButton.current;

    (next ?? (edit?.disabled === false ? edit : heading.current))?.focus();
  }

  const restoreFocus = useEvidenceRemovalFocus(
    confirmation,
    entry.media.some(({ id }) => id === confirmation?.image.id),
    focusAfterRemoval,
  );

  return (
    <>
      <FileTiles
        label="Screenshots"
        viewerFallback={heading}
        tiles={entry.media.map((image, index) => ({
          file: {
            name: image.fileName,
            url: image.url,
            contentType: image.contentType,
            sizeBytes: image.sizeBytes,
          },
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
                setConfirmation({
                  image,
                  targetId: image.id,
                  earlier: new Set(
                    entry.media.slice(0, index).map(({ id }) => id),
                  ),
                  opener: event.currentTarget,
                  status: "open",
                });
              }}
            >
              Remove
            </Button>
          ) : undefined,
        }))}
      />
      <ConfirmDialog
        open={confirmation?.status === "open" && canEdit}
        busy={busy}
        question="Remove screenshot?"
        description={
          <>“{confirmation?.image.fileName}” will be permanently removed.</>
        }
        cancel="Cancel"
        confirm="Remove screenshot"
        onCancel={dismiss}
        onConfirm={(event) => {
          event.preventDefault();

          if (confirmation !== null) void confirmRemoval(confirmation);
        }}
        onCloseAutoFocus={restoreFocus}
      />
      <UploadList
        label="Screenshots being added"
        entries={uploads.entries}
        onDismiss={uploads.handleDismiss}
        onRetry={canEdit ? uploads.handleRetry : undefined}
      />
      {problem ? (
        <p role="alert" className="text-[13px] text-danger">
          {problem}
        </p>
      ) : null}
    </>
  );
}
