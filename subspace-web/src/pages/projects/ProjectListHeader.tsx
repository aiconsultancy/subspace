import {
  Link,
  Navigate,
  useLocation,
  useNavigate,
} from "@tanstack/react-router";
import { useState } from "react";

import { Button } from "@/components/ui/button.tsx";
import { PageHeader } from "@/components/patterns/PageHeader.tsx";
import { valueLinkClass } from "@/components/patterns/classes.ts";
import { useIdentity } from "@/integrations/identity/queries.ts";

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
  const navigate = useNavigate();

  // The address says whether the types are open, so a link can open them.
  const showTypes = useLocation({
    select: ({ hash }) => hash === "document-types",
  });

  // Administrators manage the types under Admin; everyone else reads them here.
  const { isAdmin } = useIdentity().me;
  const hasArchived = archived.length > 0;

  return (
    <>
      <PageHeader
        title="Projects"
        description={listDescription(scoped)}
        width="full"
        actions={
          <>
            {isAdmin ? null : (
              <Button
                variant="outline"
                size="sm"
                aria-expanded={showTypes}
                onClick={() => {
                  void navigate({
                    to: "/projects",
                    hash: showTypes ? "" : "document-types",
                    replace: true,
                    resetScroll: false,
                    hashScrollIntoView: false,
                  });
                }}
              >
                Document types
              </Button>
            )}
            {hasArchived ? (
              <Button
                variant="outline"
                size="sm"
                aria-pressed={showArchived}
                onClick={() => {
                  setShowArchived(!showArchived);
                }}
              >
                {/* Beside the title, the whole label does not fit a small phone. */}
                <span>
                  Archived <span className="max-[400px]:sr-only">projects</span>
                </span>
              </Button>
            ) : null}
          </>
        }
      />
      {showTypes && isAdmin ? (
        <Navigate to="/admin/document-types" replace />
      ) : null}
      {showTypes && !isAdmin ? (
        <div id="document-types">
          <DocumentTypes />
        </div>
      ) : null}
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
