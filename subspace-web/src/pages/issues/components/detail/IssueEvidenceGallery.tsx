import { useLayoutEffect, useRef, useState } from "react";

import { FileTiles } from "@/components/content/index.ts";
import { ConfirmDialog } from "@/components/patterns/ConfirmDialog.tsx";
import { Button } from "@/components/ui/button.tsx";
import { UploadList } from "@/pages/issues/components/files/UploadList.tsx";
import { useTargetUploads } from "@/pages/issues/components/files/use-target-uploads.ts";

import type { IssueEvidence } from "@/integrations/issues/types.ts";
import type { RefObject } from "react";

interface IssueEvidenceGalleryProps {
  readonly issueKey: string;
  readonly entry: IssueEvidence;
  readonly canEdit: boolean;
  readonly busy: boolean;
  readonly heading: RefObject<HTMLHeadingElement | null>;
  readonly editButton: RefObject<HTMLButtonElement | null>;
  readonly onRemoveImage: (id: string) => Promise<boolean>;
}

/** One entry's screenshot tiles and upload progress. */
export function IssueEvidenceGallery({
  issueKey,
  entry,
  canEdit,
  busy,
  heading,
  editButton,
  onRemoveImage,
}: IssueEvidenceGalleryProps) {
  const uploads = useTargetUploads({
    key: issueKey,
    kind: "evidence",
    evidenceId: entry.id,
  });

  const [confirmId, setConfirmId] = useState<string | null>(null);
  const confirmation = entry.media.find(({ id }) => id === confirmId);
  const removeButtons = useRef(new Map<string, HTMLButtonElement>());
  const opener = useRef<HTMLButtonElement | null>(null);
  const finishClosing = useRef<(() => void) | null>(null);

  const [focusAfterRemoval, setFocusAfterRemoval] = useState<
    readonly string[] | null
  >(null);

  useLayoutEffect(() => {
    if (busy || focusAfterRemoval === null) return;

    const neighbour = focusAfterRemoval
      .map((id) => removeButtons.current.get(id))
      .find((button) => button?.disabled === false);

    const edit = editButton.current;

    (neighbour ?? (edit?.disabled === false ? edit : heading.current))?.focus();
    // oxlint-disable-next-line react/set-state-in-effect -- Consume the focus request after its controls are enabled.
    setFocusAfterRemoval(null);
  }, [busy, editButton, focusAfterRemoval, heading]);

  async function confirmRemoval(id: string) {
    const ids = entry.media.map((image) => image.id);
    const index = ids.indexOf(id);
    const closed = Promise.withResolvers<void>();

    finishClosing.current = closed.resolve;

    // Radix releases its focus trap as the dialog finishes closing.
    const [removed] = await Promise.all([onRemoveImage(id), closed.promise]);

    setFocusAfterRemoval(
      removed
        ? [...ids.slice(index + 1), ...ids.slice(0, index).toReversed()]
        : [id],
    );
  }

  return (
    <>
      <FileTiles
        label="Screenshots"
        viewerFallback={heading}
        tiles={entry.media.map((image) => ({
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
              disabled={busy}
              aria-label={`Remove ${image.fileName}`}
              onClick={(event) => {
                opener.current = event.currentTarget;
                setConfirmId(image.id);
              }}
            >
              Remove
            </Button>
          ) : undefined,
        }))}
      />
      <ConfirmDialog
        open={confirmation !== undefined && canEdit}
        question="Remove screenshot?"
        description={
          <>“{confirmation?.fileName}” will be permanently removed.</>
        }
        cancel="Cancel"
        confirm="Remove screenshot"
        onCancel={() => {
          setConfirmId(null);
        }}
        onConfirm={() => {
          if (confirmation !== undefined) void confirmRemoval(confirmation.id);
        }}
        onCloseAutoFocus={(event) => {
          event.preventDefault();

          if (finishClosing.current === null) opener.current?.focus();
          else finishClosing.current();

          finishClosing.current = null;
        }}
      />
      <UploadList
        label="Screenshots being added"
        entries={uploads.entries}
        onDismiss={uploads.handleDismiss}
        onRetry={canEdit ? uploads.handleRetry : undefined}
      />
    </>
  );
}
