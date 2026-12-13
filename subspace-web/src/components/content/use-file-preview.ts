import { queryOptions, useQuery } from "@tanstack/react-query";

import { useServices } from "@/app/services-context.ts";
import { fileQuery } from "@/integrations/files/queries.ts";
import { contentKeys } from "@/integrations/files/keys.ts";
import { leadingBytes, readTextPreview } from "@/lib/files/blob-sources.ts";
import { cleanFileName } from "@/lib/files/download-name.ts";
import { choosePreview } from "@/lib/files/preview-plan.ts";

import type { Services } from "@/app/services.ts";
import type { PreviewChoice } from "@/lib/files/preview-plan.ts";

/** A fetched file and how the viewer shows it. */
export interface FilePreview {
  readonly blob: Blob;
  /** The served name (from `Content-Disposition`) or the item's, cleaned. */
  readonly name: string;
  /** The API's type, else the response's. */
  readonly contentType: string | null;
  readonly sizeBytes: number;
  readonly choice: PreviewChoice;
  /** The start of a text or Markdown file. */
  readonly text: string | null;
}

export interface PreviewSource {
  readonly url: string;
  readonly name: string;
  readonly contentType: string | null;
}

function pdfViewerEnabled() {
  return "pdfViewerEnabled" in navigator
    ? navigator.pdfViewerEnabled
    : undefined;
}

export function filePreviewQuery(services: Services, source: PreviewSource) {
  return queryOptions({
    queryKey: [...contentKeys.file(source.url), "preview"] as const,
    queryFn: async (): Promise<FilePreview> => {
      const bytes = await services.queryClient.query(
        fileQuery(services, source.url),
      );

      const { blob } = bytes;
      const contentType = source.contentType ?? (blob.type || null);
      const name = cleanFileName(bytes.fileName ?? source.name);

      const choice = choosePreview({
        contentType,
        fileName: name,
        sizeBytes: blob.size,
        leadingBytes: await leadingBytes(blob),
        pdfViewerEnabled: pdfViewerEnabled(),
      });

      const shown =
        choice.kind === "text" ||
        choice.kind === "markdown" ||
        choice.kind === "mermaid"
          ? await readTextPreview(blob)
          : null;

      return {
        blob,
        name,
        contentType,
        sizeBytes: blob.size,
        choice,
        text: shown?.text ?? null,
      };
    },
    staleTime: Number.POSITIVE_INFINITY,
    gcTime: 60_000,
    retry: false,
  });
}

/** A file fetched and checked for the viewer, once `enabled`. */
export function useFilePreview(source: PreviewSource, enabled: boolean) {
  const services = useServices();

  return useQuery({ ...filePreviewQuery(services, source), enabled });
}
