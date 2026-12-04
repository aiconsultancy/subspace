import { Markdown } from "@/components/content/index.ts";
import { Breadcrumbs } from "@/components/patterns/Breadcrumbs.tsx";
import { Callout } from "@/components/patterns/Callout.tsx";
import { ReadOnlyNotice } from "@/components/patterns/ReadOnlyNotice.tsx";

import { panelClass } from "./components/panel.ts";

import type { ProjectDocument } from "@/integrations/documents/types.ts";
import type { Project } from "@/integrations/projects/types.ts";

export interface ProjectDocumentContentProps {
  readonly projectKey: string;
  /** The live project, when it is in the person's directory. */
  readonly project: Project | undefined;
  readonly document: ProjectDocument;
  readonly readOnly: boolean;
}

/** A loaded project document: its trail, notices and Markdown. */
export function ProjectDocumentContent({
  projectKey,
  project,
  document,
  readOnly,
}: ProjectDocumentContentProps) {
  const content = document.content.trim();

  return (
    <>
      <Breadcrumbs
        items={[
          { label: "Projects", to: "/projects" },
          {
            label:
              project === undefined
                ? projectKey
                : `${projectKey} · ${project.name}`,
            to: `/projects/${projectKey}`,
          },
          { label: document.title },
        ]}
      />
      {readOnly && project ? (
        <ReadOnlyNotice initiative={project.name} />
      ) : null}
      {document.archivedAt === null ? null : (
        <Callout tone="info" className="mb-4">
          This document is archived.
        </Callout>
      )}
      <article aria-label={document.title} className={panelClass}>
        {content === "" ? (
          <p className="text-muted-foreground">This document is empty.</p>
        ) : (
          <Markdown source={document.content} />
        )}
      </article>
    </>
  );
}
