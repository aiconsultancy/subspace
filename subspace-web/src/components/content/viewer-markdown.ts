import { useFileViewer } from "./file-viewer-store.ts";

/** The open viewer's owner, so Markdown shown in it opens files in place. */
export function useViewerOwner() {
  return useFileViewer()?.owner ?? "";
}
