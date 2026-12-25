import { Link, useLocation } from "@tanstack/react-router";
import { useState } from "react";

import { Button } from "@/components/ui/button.tsx";
import { PageHeader } from "@/components/patterns/PageHeader.tsx";
import { valueLinkClass } from "@/components/patterns/classes.ts";

import { DocumentTypes } from "./document-types/DocumentTypes.tsx";
import { listDescription } from "./initiative-view.ts";

import type { Project } from "@/integrations/projects/types.ts";

export function ProjectListHeader({
  scoped,
  archived,
}: {
  readonly scoped: boolean;
  readonly archived: readonly Project[];
}) {
  const [showArchived, setShowArchived] = useState(false);

  const linked = useLocation({
    select: ({ hash }) => hash === "document-types",
  });

  const [showTypes, setShowTypes] = useState(linked);
  const hasArchived = archived.length > 0;

  return (
    <>
      <PageHeader
        title="Projects"
        description={listDescription(scoped)}
        width="full"
        actions={
          <div className="flex flex-wrap gap-2">
            <Button
              variant="outline"
              size="sm"
              aria-expanded={showTypes}
              onClick={() => {
                setShowTypes(!showTypes);
              }}
            >
              Document types
            </Button>
            {hasArchived ? (
              <Button
                variant="outline"
                size="sm"
                aria-pressed={showArchived}
                onClick={() => {
                  setShowArchived(!showArchived);
                }}
              >
                Archived projects
              </Button>
            ) : null}
          </div>
        }
      />
      {showTypes ? <DocumentTypes /> : null}
      {showArchived && hasArchived ? (
        <ul
          aria-label="Archived projects"
          className="mb-4 divide-y divide-line"
        >
          {archived.map((project) => (
            <li key={project.id} className="py-3">
              <Link
                className={valueLinkClass}
                to="/projects/$projectKey/settings"
                params={{ projectKey: project.key }}
              >
                {project.name} · {project.key}
              </Link>
            </li>
          ))}
        </ul>
      ) : null}
    </>
  );
}
