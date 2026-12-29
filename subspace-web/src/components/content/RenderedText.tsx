import { cn } from "cn";
import { useMemo } from "react";

import { useLiveRefs } from "@/integrations/refs/queries.ts";

import { openFileViewer } from "./file-viewer-store.ts";
import { markdownTree } from "./markdown-tree.tsx";

import type { ReactNode } from "react";
import type { RenderedMarkdown } from "@/lib/markdown/render-markdown.ts";
import type { TextRuns } from "./markdown-tree.tsx";
import type { ViewerItem } from "./types.ts";

import "./content.css";

interface RenderedTextProps {
  readonly rendered: RenderedMarkdown;
  readonly className?: string | undefined;
  /** The viewer owner that issue-file links open the viewer as. */
  readonly owner: string;
  /** Draws the runs of text; keep it the same object between renders. */
  readonly runs?: TextRuns | undefined;
  readonly children?: ReactNode;
}

/** What `renderMarkdown` gives, on the page. */
export function RenderedText({
  rendered,
  className,
  owner,
  runs,
  children,
}: RenderedTextProps) {
  const tree = useMemo(() => {
    const files = rendered.files.map((file): ViewerItem => ({
      kind: "file",
      url: file.url,
      name: file.name,
      contentType: null,
      sizeBytes: null,
    }));

    return markdownTree(rendered.html, {
      codeCopies: rendered.codeCopies,
      runs,
      openFile: (index, opener) => {
        openFileViewer(owner, files, index, opener);
      },
    });
  }, [rendered, owner, runs]);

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
