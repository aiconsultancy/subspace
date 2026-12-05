import { useEffect, useState } from "react";

import { useFileCache } from "@/integrations/files/queries.ts";
import { dataUrl, retype } from "@/lib/files/blob-sources.ts";
import { SVG_TYPE, isSvgType } from "@/lib/files/file-kind.ts";

import type { ObjectUrlLease } from "@/lib/files/blob-cache.ts";

interface Shown {
  readonly blob: Blob;
  readonly type: string;
  readonly url: string;
}

/**
 * A URL that shows fetched bytes as `type`: a shared object URL from the
 * file cache, released when the caller is done, or for SVG a `data:` URL
 * (an SVG object URL opened in its own tab would run as a page of the
 * app). Null until ready.
 */
export function useObjectUrl(
  key: string,
  blob: Blob | undefined,
  type: string,
) {
  const cache = useFileCache();
  const [shown, setShown] = useState<Shown | null>(null);

  useEffect(() => {
    if (blob === undefined) return;

    let live = true;
    let lease: ObjectUrlLease | null = null;

    async function show(bytes: Blob) {
      if (isSvgType(type)) {
        const url = await dataUrl(bytes, SVG_TYPE);

        if (live) setShown({ blob: bytes, type, url });

        return;
      }

      lease = cache.acquireUrl(`${key}#${type}`, retype(bytes, type));
      setShown({ blob: bytes, type, url: lease.url });
    }

    void show(blob);

    return () => {
      live = false;
      lease?.release();
    };
  }, [cache, key, blob, type]);

  return shown !== null && shown.blob === blob && shown.type === type
    ? shown.url
    : null;
}
