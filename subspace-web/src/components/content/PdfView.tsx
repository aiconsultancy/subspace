import { PDF_TYPE } from "@/lib/files/file-kind.ts";

import { useObjectUrl } from "./use-object-url.ts";

export interface PdfViewProps {
  readonly fileKey: string;
  /** Bytes already checked to start like a PDF. */
  readonly blob: Blob;
  readonly title: string;
}

/** The browser's own PDF viewer, filling the stage. */
export function PdfView({ fileKey, blob, title }: PdfViewProps) {
  const url = useObjectUrl(fileKey, blob, PDF_TYPE);

  return url === null ? null : (
    // Browsers do not run their PDF viewer in a sandboxed frame.
    // The frame shows a blob checked to be a PDF and typed as one, never a page.
    // oxlint-disable-next-line react/iframe-missing-sandbox
    <iframe
      src={url}
      title={`${title} (PDF)`}
      className="block size-full border-0 bg-popover"
    />
  );
}
