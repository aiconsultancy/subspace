import { cn } from "cn";
import { useMemo } from "react";

import { useLiveRefs, useRefPattern } from "@/integrations/refs/queries.ts";
import { renderMarkdown } from "@/lib/markdown/render-markdown.ts";

import { openFileViewer } from "./file-viewer-store.ts";
import { markdownTree } from "./markdown-tree.tsx";

import type { ReactNode } from "react";
import type { ViewerItem } from "./types.ts";

import "./content.css";

export interface MarkdownBodyProps {
  /** Markdown as the API stores it. */
  readonly source: string;
  readonly className?: string | undefined;
  /** Issue-file images inline (the default) or as links that open the viewer. */
  readonly fileImages?: "inline" | "link" | undefined;
  /** The viewer owner that issue-file links open the viewer as. */
  readonly owner: string;
  readonly children?: ReactNode;
}

/**
 * The rendered Markdown without a viewer of its own: issue-file links open
 * the viewer as `owner`. `Markdown` pairs it with a viewer host; the viewer
 * uses it directly, so a file link in a previewed file opens in place.
 */
export function MarkdownBody({
  source,
  className,
  fileImages = "inline",
  owner,
  children,
}: MarkdownBodyProps) {
  const pattern = useRefPattern();

  const rendered = useMemo(
    () => renderMarkdown(source, { refPattern: pattern, fileImages }),
    [source, pattern, fileImages],
  );

  const tree = useMemo(() => {
    const files = rendered.files.map((file): ViewerItem => ({
      kind: "file",
      url: file.url,
      name: file.name,
      contentType: null,
      sizeBytes: null,
    }));

    return markdownTree(rendered.html, {
      openFile: (index, opener) => {
        openFileViewer(owner, files, index, opener);
      },
    });
  }, [rendered, owner]);

  const projectKeys = useMemo(
    () =>
      rendered.references.flatMap((reference) =>
        reference.kind === "issue" ? [reference.projectKey] : [],
      ),
    [rendered.references],
  );

  useLiveRefs(projectKeys);

  return (
    <div className={cn("markdown", className)}>
      {tree}
      {children}
    </div>
  );
}
