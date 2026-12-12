import { FileTiles } from "@/components/content/index.ts";
import { Button } from "@/components/ui/button.tsx";
import { UploadList } from "@/pages/issues/components/files/UploadList.tsx";
import { useTargetUploads } from "@/pages/issues/components/files/use-target-uploads.ts";

import type { IssueEvidence } from "@/integrations/issues/types.ts";

interface IssueEvidenceGalleryProps {
  readonly issueKey: string;
  readonly entry: IssueEvidence;
  readonly canEdit: boolean;
  readonly busy: boolean;
  readonly onRemoveImage: (id: string) => void;
}

/** One entry's screenshot tiles and upload progress. */
export function IssueEvidenceGallery({
  issueKey,
  entry,
  canEdit,
  busy,
  onRemoveImage,
}: IssueEvidenceGalleryProps) {
  const uploads = useTargetUploads({
    key: issueKey,
    kind: "evidence",
    evidenceId: entry.id,
  });

  return (
    <>
      {entry.media.length > 0 ? (
        <FileTiles
          label="Screenshots"
          tiles={entry.media.map((image) => ({
            file: {
              name: image.fileName,
              url: image.url,
              contentType: image.contentType,
              sizeBytes: image.sizeBytes,
            },
            action: canEdit ? (
              <Button
                variant="ghost"
                size="xs"
                className="self-start"
                disabled={busy}
                aria-label={`Remove ${image.fileName}`}
                onClick={() => {
                  onRemoveImage(image.id);
                }}
              >
                Remove
              </Button>
            ) : undefined,
          }))}
        />
      ) : null}
      <UploadList
        label="Screenshots being added"
        entries={uploads.entries}
        onDismiss={uploads.handleDismiss}
        onRetry={canEdit ? uploads.handleRetry : undefined}
      />
    </>
  );
}
