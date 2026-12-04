import { useFileBytes } from "@/integrations/files/queries.ts";
import { baseContentType, isImageType } from "@/lib/files/file-kind.ts";

import { useObjectUrl } from "./use-object-url.ts";

export interface MarkdownFileImageProps {
  /** The issue file's API path. */
  readonly url: string;
  readonly alt: string;
  readonly title: string | null;
  readonly onOpen: (opener: HTMLElement) => void;
}

/**
 * An issue-file image in Markdown, fetched with the sign-in token and shown
 * through an object URL. Activating it opens the viewer. Until it loads,
 * or if it cannot, its text stands in.
 */
export function MarkdownFileImage({
  url,
  alt,
  title,
  onOpen,
}: MarkdownFileImageProps) {
  const bytes = useFileBytes(url);
  const blob = bytes.data?.blob;
  const type = baseContentType(blob?.type ?? "");
  const source = useObjectUrl(url, isImageType(type) ? blob : undefined, type);

  return (
    <button
      type="button"
      aria-haspopup="dialog"
      title={title ?? undefined}
      onClick={(event) => {
        onOpen(event.currentTarget);
      }}
      className="block max-w-full rounded-md text-left focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-solid focus-visible:outline-ring"
    >
      {source === null ? (
        <span className="markdown-image-link">[Image: {alt}]</span>
      ) : (
        <img src={source} alt={alt} className="markdown-file-image" />
      )}
    </button>
  );
}
