import { useState } from "react";

import { Button } from "@/components/ui/button.tsx";
import { canManageProjectPages } from "@/integrations/documents/access.ts";
import { useIdentity } from "@/integrations/identity/queries.ts";

import { NewDocumentDrawer } from "./NewDocumentDrawer.tsx";

import type { Project } from "@/integrations/projects/types.ts";

/** The Documents page's header action, for people who may add to the project on screen. */
export function NewDocumentAction({
  project,
  projects,
}: {
  readonly project: Project;
  readonly projects: readonly Project[];
}) {
  const identity = useIdentity();
  const [open, setOpen] = useState(false);

  const homes = projects.filter((item) =>
    canManageProjectPages(identity, item),
  );

  if (!canManageProjectPages(identity, project)) return null;

  return (
    <>
      <Button
        size="sm"
        onClick={() => {
          setOpen(true);
        }}
      >
        New document
      </Button>
      {open ? (
        <NewDocumentDrawer
          project={project}
          homes={homes}
          onClose={() => {
            setOpen(false);
          }}
        />
      ) : null}
    </>
  );
}
