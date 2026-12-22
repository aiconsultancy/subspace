import { useMemo } from "react";

import { FileTiles } from "@/components/content/index.ts";
import {
  useAttachments,
  useIssueImages,
} from "@/integrations/issues/queries.ts";
import { unlessGone } from "@/lib/api/errors.ts";
import { isImageType } from "@/lib/files/file-kind.ts";
import { issueImageUrls } from "@/lib/markdown/markdown-parser.ts";

import { Callout } from "./Callout.tsx";
import { RefreshNotice } from "./RefreshNotice.tsx";

interface RoundImagesProps {
  readonly issueId: string;
  readonly issueKey: string;
  readonly content: string;
}

/** Resolve only Markdown images present in this issue's media or file list, in document order. */
export function RoundImages({ issueId, issueKey, content }: RoundImagesProps) {
  const urls = useMemo(() => issueImageUrls(content), [content]);

  const needsMedia = urls.some((url) =>
    url.startsWith("/api/v1/issues/media/"),
  );

  const images = useIssueImages(issueId, needsMedia);

  const needsFiles = urls.some((url) =>
    url.startsWith("/api/v1/issues/attachments/"),
  );

  const files = useAttachments(issueKey, needsFiles);
  const media = unlessGone(images.data, images.error);
  const attachments = unlessGone(files.data, files.error);

  const available = new Map(
    [
      ...(media?.items ?? []).filter(
        (image) =>
          image.issueId === issueId &&
          image.url === `/api/v1/issues/media/${image.id}`,
      ),
      ...(attachments ?? []).filter(
        (file) => file.url === `/api/v1/issues/attachments/${file.mediaId}`,
      ),
    ].map((item) => [item.url, item] as const),
  );

  const tiles = urls.flatMap((url) => {
    const item = available.get(url);

    if (!item || !isImageType(item.contentType)) return [];

    const { fileName: name, contentType, sizeBytes } = item;

    return [{ file: { url, name, contentType, sizeBytes } }];
  });

  if (urls.length === 0)
    return <p>No issue screenshots are embedded in this revision.</p>;

  const pending =
    (needsMedia && images.isPending) || (needsFiles && files.isPending);

  const missing = urls.length - tiles.length;

  return (
    <>
      <RefreshNotice
        failed={
          (needsMedia && images.isRefetchError && media !== undefined) ||
          (needsFiles && files.isRefetchError && attachments !== undefined)
        }
      />
      {pending ? <p>Loading screenshots…</p> : null}
      {!pending && missing > 0 ? (
        <Callout tone="warning">
          {missing} of {urls.length} screenshots unavailable.
        </Callout>
      ) : null}
      <FileTiles label="Screenshots in this revision" tiles={tiles} />
    </>
  );
}
