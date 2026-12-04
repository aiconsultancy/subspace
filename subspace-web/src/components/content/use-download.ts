import { useState } from "react";

import { useServices } from "@/app/services-context.ts";
import { fileQuery } from "@/integrations/files/queries.ts";
import { toApiError } from "@/lib/api/errors.ts";
import { saveBlob } from "@/lib/files/blob-sources.ts";
import { safeDownloadName } from "@/lib/files/download-name.ts";

import type { ApiError } from "@/lib/api/errors.ts";

export interface DownloadTarget {
  readonly url: string;
  readonly name: string;
  readonly contentType: string | null;
}

/**
 * Downloads a file with the sign-in token, under a safe name and typed so
 * it never opens as a page. Says while it runs and keeps the last failure
 * until the next attempt or `clear`.
 */
export function useDownload() {
  const services = useServices();
  const [downloading, setDownloading] = useState(false);
  const [failure, setFailure] = useState<ApiError | null>(null);

  async function download(target: DownloadTarget) {
    setDownloading(true);
    setFailure(null);

    try {
      const bytes = await services.queryClient.query(
        fileQuery(services, target.url),
      );

      saveBlob(
        bytes.blob,
        safeDownloadName(
          bytes.fileName ?? target.name,
          target.contentType ?? (bytes.blob.type || null),
        ),
      );
      setDownloading(false);
    } catch (error) {
      setFailure(toApiError(error));
      setDownloading(false);
    }
  }

  return {
    downloading,
    error: failure,
    download,
    clear: () => {
      setFailure(null);
    },
  };
}
