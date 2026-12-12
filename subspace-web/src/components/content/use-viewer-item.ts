import { useRef, useState } from "react";

import { problemMessage } from "@/lib/api/messages.ts";
import { planPreview } from "@/lib/files/preview-plan.ts";

import { zoomIn, zoomOut } from "./image-zoom.ts";
import { useDownload } from "./use-download.ts";
import { useFilePreview } from "./use-file-preview.ts";
import { entryKey, entrySummary, entryTitle } from "./viewer-entry.ts";

import type { ViewerItem } from "./types.ts";
import type { FileDownload, ImageControls } from "./viewer-controls.ts";

/** What resets when the viewer moves to another item. */
interface ItemView {
  readonly key: string;
  readonly zoom: number | null;
  readonly fitScale: number;
  readonly showSource: boolean;
}

function freshView(key: string): ItemView {
  return { key, zoom: null, fitScale: 1, showSource: false };
}

const NO_FILE = {
  kind: "file",
  url: "",
  name: "",
  contentType: null,
  sizeBytes: null,
} as const;

/**
 * The viewer's current item: its plan and preview, its title, its zoom
 * and source toggle (fresh for every item) and its download.
 */
export function useViewerItem(items: readonly ViewerItem[], index: number) {
  const region = useRef<HTMLElement>(null);
  const item = items[index] ?? items[0];
  const key = item === undefined ? "" : entryKey(item);
  const [view, setView] = useState<ItemView>(() => freshView(key));
  const [problemKey, setProblemKey] = useState<string | null>(null);
  const downloads = useDownload();

  // Every visit to an item starts fresh, coming back included.
  const shown = view.key === key ? view : freshView(key);

  if (shown !== view) setView(shown);
  const file = item?.kind === "file" ? item : NO_FILE;

  const plan = planPreview({
    contentType: file.contentType,
    fileName: file.name,
    sizeBytes: file.sizeBytes,
  });

  const fetches = item?.kind === "file" && plan.fetch;
  const preview = useFilePreview(file, fetches);
  const previewData = fetches ? preview.data : undefined;
  const title = item === undefined ? "" : entryTitle(item, previewData);

  function update(change: Partial<Omit<ItemView, "key">>) {
    setView({ ...shown, ...change });
  }

  function zoom(direction: "in" | "out" | "fit") {
    if (direction === "fit") {
      update({ zoom: null });

      return;
    }

    update({
      zoom:
        direction === "in"
          ? zoomIn(shown.zoom, shown.fitScale)
          : zoomOut(shown.zoom, shown.fitScale),
    });
  }

  const image: ImageControls = {
    zoom: shown.zoom,
    region,
    onFitScale: (fitScale) => {
      if (fitScale !== shown.fitScale) update({ fitScale });
    },
    onToggle: () => {
      const zooming = shown.zoom === null;

      update({ zoom: zooming ? 1 : null });

      if (zooming) region.current?.focus();
    },
  };

  const download: FileDownload = {
    downloading: downloads.downloading,
    onDownload: () => {
      if (item?.kind !== "file") return;

      setProblemKey(key);
      void downloads.download({
        url: item.url,
        name: title,
        contentType: item.contentType ?? previewData?.contentType ?? null,
      });
    },
  };

  return {
    item,
    title,
    summary: item === undefined ? "" : entrySummary(item, previewData),
    /** Why the file is not fetched at all, or null when it is. */
    cardReason: item?.kind === "file" && !plan.fetch ? plan.reason : null,
    preview: previewData,
    previewError: fetches ? preview.error : null,
    retry: () => {
      void preview.refetch();
    },
    choice: previewData?.choice.kind,
    image,
    zoom,
    showSource: shown.showSource,
    toggleSource: () => {
      update({ showSource: !shown.showSource });
    },
    download,
    clearDownload: downloads.clear,
    problem:
      downloads.error !== null && problemKey === key
        ? problemMessage(downloads.error, "file")
        : null,
  };
}
