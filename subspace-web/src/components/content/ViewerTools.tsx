import { Icon } from "@/components/patterns/Icon.tsx";
import { Button } from "@/components/ui/button.tsx";

import { DocumentPageLink } from "./DocumentPageLink.tsx";
import { ViewerZoomTools } from "./ViewerZoomTools.tsx";

import type { ViewerItem } from "./types.ts";
import type { FileDownload } from "./viewer-controls.ts";
import type { PreviewChoice } from "@/lib/files/preview-plan.ts";

export interface ViewerToolsProps {
  readonly item: ViewerItem;
  readonly choice: PreviewChoice["kind"] | undefined;
  readonly zoom: number | null;
  readonly onZoom: (direction: "in" | "out") => void;
  readonly onToggleZoom: () => void;
  readonly showSource: boolean;
  readonly onToggleSource: () => void;
  readonly download: FileDownload;
}

/** The header's tools: zoom for images, the source toggle for Markdown and Mermaid, and download or open. */
export function ViewerTools({
  item,
  choice,
  zoom,
  onZoom,
  onToggleZoom,
  showSource,
  onToggleSource,
  download,
}: ViewerToolsProps) {
  const { downloading, onDownload } = download;

  return (
    <>
      {choice === "image" ? (
        <ViewerZoomTools
          zoom={zoom}
          onZoomIn={() => {
            onZoom("in");
          }}
          onZoomOut={() => {
            onZoom("out");
          }}
          onToggle={onToggleZoom}
        />
      ) : null}
      {choice === "markdown" || choice === "mermaid" ? (
        <Button
          size="sm"
          variant="ghost"
          aria-pressed={showSource}
          onClick={onToggleSource}
          className="aria-pressed:bg-accent"
        >
          Show source
        </Button>
      ) : null}
      {item.kind === "document" ? (
        <DocumentPageLink document={item} />
      ) : (
        <Button size="sm" disabled={downloading} onClick={onDownload}>
          <Icon name="download" />
          {downloading ? "Downloading…" : "Download"}
        </Button>
      )}
    </>
  );
}
