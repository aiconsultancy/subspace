import { Link } from "@tanstack/react-router";
import { useState } from "react";

import { Button } from "@/components/ui/button.tsx";
import { PageHeader } from "@/components/patterns/PageHeader.tsx";
import { valueLinkClass } from "@/components/patterns/classes.ts";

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

  const header = (
    <PageHeader
      title="Projects"
      description={listDescription(scoped)}
      width="full"
      actions={
        archived.length > 0 ? (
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
        ) : null
      }
    />
  );

  return (
    <>
      {header}
      {showArchived && archived.length > 0 ? (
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
