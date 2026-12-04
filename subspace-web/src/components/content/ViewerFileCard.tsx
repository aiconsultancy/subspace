import { Icon } from "@/components/patterns/Icon.tsx";
import { Button } from "@/components/ui/button.tsx";
import { PREVIEW_CARD_MESSAGES } from "@/lib/files/preview-plan.ts";

import { FileThumb } from "./FileThumb.tsx";

import type { ViewerItem } from "./types.ts";
import type { PreviewCardReason } from "@/lib/files/preview-plan.ts";

export interface ViewerFileCardProps {
  readonly item: ViewerItem;
  readonly title: string;
  readonly reason: PreviewCardReason;
  readonly downloading: boolean;
  readonly onDownload: () => void;
}

/** A file the viewer cannot preview: its type card, why, and Download. */
export function ViewerFileCard({
  item,
  title,
  reason,
  downloading,
  onDownload,
}: ViewerFileCardProps) {
  return (
    <div className="flex size-full items-center justify-center overflow-auto p-6">
      <div className="flex max-w-[44ch] flex-col items-center gap-3 text-center">
        <FileThumb
          item={item}
          size="card"
          className="rounded-lg border border-line"
        />
        <p className="max-w-full font-semibold break-words text-strong">
          {title}
        </p>
        <p className="text-muted-foreground">{PREVIEW_CARD_MESSAGES[reason]}</p>
        <Button size="sm" disabled={downloading} onClick={onDownload}>
          <Icon name="download" />
          {downloading ? "Downloading…" : "Download"}
        </Button>
      </div>
    </div>
  );
}
