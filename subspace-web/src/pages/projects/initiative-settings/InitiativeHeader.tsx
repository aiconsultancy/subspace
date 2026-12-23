import { Link } from "@tanstack/react-router";
import { useState } from "react";

import { PageHeader } from "@/components/patterns/PageHeader.tsx";
import { Button } from "@/components/ui/button.tsx";

import { ChannelsEditor } from "./ChannelsEditor.tsx";
import { DetailsEditor } from "./DetailsEditor.tsx";
import { InitiativeArchive } from "./InitiativeArchive.tsx";
import { InitiativePeople } from "./InitiativePeople.tsx";
import { canManageInitiative } from "./permissions.ts";

import type { InitiativeDetail } from "@/integrations/initiatives/types.ts";

export function InitiativeHeader({
  initiative,
  me,
}: {
  readonly initiative: InitiativeDetail;
  readonly me: Parameters<typeof canManageInitiative>[0];
}) {
  const [settings, setSettings] = useState(false);
  const [visited, setVisited] = useState(false);
  const admin = me.kind === "human" && me.isAdmin;

  const canManage = canManageInitiative(me, initiative);

  const editable = !initiative.archived && !initiative.ancestorArchived;
  const archivedParent = initiative.path.find(({ archived }) => archived);

  return (
    <>
      <PageHeader
        title={initiative.name}
        description={`Projects in the ${initiative.name} initiative.`}
        actions={
          canManage ? (
            <Button
              type="button"
              size="sm"
              variant="outline"
              aria-expanded={settings}
              aria-controls={visited ? "initiative-settings" : undefined}
              onClick={() => {
                setVisited(true);
                setSettings(!settings);
              }}
            >
              Initiative settings
            </Button>
          ) : null
        }
      />
      {initiative.description ? (
        <p className="mb-3 whitespace-pre-wrap break-words text-sm">
          {initiative.description}
        </p>
      ) : null}
      {canManage && visited ? (
        <div
          id="initiative-settings"
          hidden={!settings}
          className="mb-4 space-y-3"
        >
          {editable ? (
            <InitiativePeople
              initiative={initiative}
              scoped={me.initiativeAccessMode === "scoped"}
            />
          ) : null}
          {editable ? <DetailsEditor initiative={initiative} /> : null}
          {editable && admin ? (
            <ChannelsEditor initiative={initiative} />
          ) : null}
          {admin && editable ? (
            <Button asChild size="sm" variant="outline">
              <Link to="/admin/access" search={{ initiative: initiative.id }}>
                Fleets and repositories
              </Link>
            </Button>
          ) : null}
          {initiative.ancestorArchived ? (
            <p className="text-sm text-muted-foreground">
              Restore the archived parent before making changes.
              {archivedParent ? (
                <>
                  {" "}
                  <Link
                    to="/projects"
                    search={{ initiative: archivedParent.id }}
                  >
                    {archivedParent.name}
                  </Link>
                </>
              ) : null}
            </p>
          ) : (
            <InitiativeArchive initiative={initiative} />
          )}
        </div>
      ) : null}
      {initiative.archived || initiative.ancestorArchived ? (
        <p className="mb-3 text-sm text-muted-foreground">Archived branch</p>
      ) : null}
    </>
  );
}
