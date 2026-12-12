import { useRef, useState } from "react";

import { FileTiles } from "@/components/content/index.ts";
import { ConfirmDialog } from "@/components/patterns/ConfirmDialog.tsx";
import { Button } from "@/components/ui/button.tsx";
import { useRemoveIssueEvidenceImage } from "@/integrations/issues/mutations.ts";
import { UploadList } from "@/pages/issues/components/files/UploadList.tsx";
import { useTargetUploads } from "@/pages/issues/components/files/use-target-uploads.ts";

import { useIssueEvidenceRemoval } from "./use-issue-evidence-removal.ts";

import type { IssueEvidence } from "@/integrations/issues/types.ts";
import type { RefObject } from "react";

interface IssueEvidenceGalleryProps {
  readonly issueKey: string;
  readonly entry: IssueEvidence;
  readonly canEdit: boolean;
  readonly heading: RefObject<HTMLHeadingElement | null>;
  readonly editButton: RefObject<HTMLButtonElement | null>;
}

interface ScreenshotConfirmation {
  readonly image: IssueEvidence["media"][number];
  readonly earlier: ReadonlySet<string>;
  readonly opener: HTMLButtonElement;
  readonly status: "open" | "dismissed" | "removed";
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
  const { busy, problem, remove } = useIssueEvidenceRemoval();

  async function confirmRemoval(selected: ScreenshotConfirmation) {
    const removed = await remove(async () =>
      mutation.mutateAsync(selected.image.id),
    );

    setConfirmation((current) =>
      current === selected
        ? { ...selected, status: removed ? "removed" : "dismissed" }
        : current,
    );
  }

  function restoreFocus() {
    if (confirmation === null) return;

    const { image, earlier, opener, status } = confirmation;

    if (status !== "removed" && opener.isConnected && !opener.disabled) {
      opener.focus();

      return;
    }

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
        onCancel={() => {
          if (confirmation !== null)
            setConfirmation({ ...confirmation, status: "dismissed" });
        }}
        onConfirm={(event) => {
          event.preventDefault();

          if (confirmation !== null) void confirmRemoval(confirmation);
        }}
        onCloseAutoFocus={(event) => {
          event.preventDefault();

          restoreFocus();
        }}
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
