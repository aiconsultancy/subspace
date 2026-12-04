import { DocumentView } from "./DocumentView.tsx";
import { FilePreviewBody } from "./FilePreviewBody.tsx";
import { ViewerErrorCard } from "./ViewerErrorCard.tsx";
import { ViewerFileCard } from "./ViewerFileCard.tsx";
import { loadProblem } from "./viewer-problem.ts";
import { ViewerStatus } from "./ViewerStatus.tsx";

import type { ViewerItem } from "./types.ts";
import type { FilePreview } from "./use-file-preview.ts";
import type { FileDownload, ImageControls } from "./viewer-controls.ts";
import type { PreviewCardReason } from "@/lib/files/preview-plan.ts";

export interface ViewerStageProps {
  readonly item: ViewerItem;
  readonly title: string;
  /** Why the file is not fetched at all, or null when it is. */
  readonly cardReason: PreviewCardReason | null;
  readonly preview: FilePreview | undefined;
  readonly previewError: Error | null;
  readonly onRetry: () => void;
  readonly image: ImageControls;
  readonly showSource: boolean;
  readonly download: FileDownload;
}

/** The current item's body, by what it is and how far it has loaded. */
export function ViewerStage({
  item,
  title,
  cardReason,
  preview,
  previewError,
  onRetry,
  image,
  showSource,
  download,
}: ViewerStageProps) {
  if (item.kind === "document") return <DocumentView document={item} />;

  const { downloading, onDownload } = download;

  if (cardReason !== null) {
    return (
      <ViewerFileCard
        item={item}
        title={title}
        reason={cardReason}
        downloading={downloading}
        onDownload={onDownload}
      />
    );
  }

  if (preview === undefined) {
    return previewError === null ? (
      <ViewerStatus text={`Loading ${title}…`} />
    ) : (
      <ViewerErrorCard
        title={title}
        message={loadProblem(previewError, "file")}
        onRetry={onRetry}
      />
    );
  }

  return (
    <FilePreviewBody
      item={item}
      title={title}
      preview={preview}
      image={image}
      showSource={showSource}
      download={download}
    />
  );
}
