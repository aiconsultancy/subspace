import { useState } from "react";

import { ViewerErrorCard } from "./ViewerErrorCard.tsx";
import { ViewerFileCard } from "./ViewerFileCard.tsx";
import { WordFrame } from "./WordFrame.tsx";

import type { ViewerItem } from "./types.ts";

export interface WordViewProps {
  readonly item: ViewerItem;
  readonly blob: Blob;
  readonly title: string;
  readonly downloading: boolean;
  readonly onDownload: () => void;
}

/**
 * A Word document in its sandboxed frame. A damaged or oversized file gets
 * its file card; a previewer that did not load gets Try again, which
 * reuses the fetched bytes.
 */
export function WordView({
  item,
  blob,
  title,
  downloading,
  onDownload,
}: WordViewProps) {
  const [attempt, setAttempt] = useState(0);

  const [failure, setFailure] = useState<
    "not-loaded" | "too-big" | "unreadable" | null
  >(null);

  if (failure === "not-loaded")
    return (
      <ViewerErrorCard
        title={title}
        message="The preview didn’t load. Check your connection, then try again."
        onRetry={() => {
          setFailure(null);
          setAttempt((count) => count + 1);
        }}
      />
    );

  if (failure !== null)
    return (
      <ViewerFileCard
        item={item}
        title={title}
        reason={failure}
        downloading={downloading}
        onDownload={onDownload}
      />
    );

  return (
    <WordFrame
      key={attempt}
      blob={blob}
      title={title}
      onFailed={(reason) => {
        setFailure(reason ?? "not-loaded");
      }}
    />
  );
}
