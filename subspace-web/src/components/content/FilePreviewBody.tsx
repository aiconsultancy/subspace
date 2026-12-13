import { ImageView } from "./ImageView.tsx";
import { PdfView } from "./PdfView.tsx";
import { SheetView } from "./SheetView.tsx";
import { TextView } from "./TextView.tsx";
import { ViewerFileCard } from "./ViewerFileCard.tsx";
import { WordView } from "./WordView.tsx";

import type { ViewerItem } from "./types.ts";
import type { FilePreview } from "./use-file-preview.ts";
import type { FileDownload, ImageControls } from "./viewer-controls.ts";

export interface FilePreviewBodyProps {
  readonly item: Extract<ViewerItem, { kind: "file" }>;
  readonly title: string;
  readonly preview: FilePreview;
  readonly image: ImageControls;
  readonly showSource: boolean;
  readonly download: FileDownload;
}

/**
 * A fetched file's preview, by the kind its bytes and name were judged to
 * be. The Office views are keyed on the file, so moving to another cached
 * file starts afresh rather than keeping a failure or a sheet choice.
 */
export function FilePreviewBody({
  item,
  title,
  preview,
  image,
  showSource,
  download,
}: FilePreviewBodyProps) {
  const { choice, blob } = preview;
  const { downloading, onDownload } = download;
  const { onFitScale, onToggle } = image;

  switch (choice.kind) {
    case "card": {
      return (
        <ViewerFileCard
          item={item}
          title={title}
          reason={choice.reason}
          downloading={downloading}
          onDownload={onDownload}
        />
      );
    }

    case "image": {
      return (
        <ImageView
          fileKey={item.url}
          blob={blob}
          contentType={choice.contentType}
          title={title}
          zoom={image.zoom}
          onFitScale={onFitScale}
          onToggle={onToggle}
          regionRef={image.region}
        />
      );
    }

    case "pdf": {
      return <PdfView fileKey={item.url} blob={blob} title={title} />;
    }

    case "text":
    case "markdown":
    case "mermaid": {
      return (
        <TextView
          title={title}
          text={preview.text ?? ""}
          format={showSource ? "text" : choice.kind}
          truncated={choice.truncated}
        />
      );
    }

    case "docx": {
      return (
        <WordView
          key={item.url}
          item={item}
          blob={blob}
          title={title}
          downloading={downloading}
          onDownload={onDownload}
        />
      );
    }

    case "xlsx": {
      return (
        <SheetView
          key={item.url}
          item={item}
          blob={blob}
          title={title}
          downloading={downloading}
          onDownload={onDownload}
        />
      );
    }
  }
}
