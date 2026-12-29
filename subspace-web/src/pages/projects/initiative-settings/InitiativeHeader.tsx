import { OutsideInitiative } from "@/pages/projects/OutsideInitiative.tsx";
import { Link, useLocation } from "@tanstack/react-router";

import { PageHeader } from "@/components/patterns/PageHeader.tsx";
import { Button } from "@/components/ui/button.tsx";
import { InitiativeFleetSettings } from "@/pages/admin/InitiativeFleetSettings.tsx";

import { ChannelsEditor } from "./ChannelsEditor.tsx";
import { DetailsEditor } from "./DetailsEditor.tsx";
import { InitiativeArchive } from "./InitiativeArchive.tsx";
import { InitiativePeople } from "./InitiativePeople.tsx";
import { useInitiativeSetting } from "./initiative-draft-context.ts";

import type { InitiativeDetail } from "@/integrations/initiatives/types.ts";

export function InitiativeHeader({
  initiative,
  admin,
  canManage,
}: {
  readonly initiative: InitiativeDetail;
  readonly admin: boolean;
  readonly canManage: boolean;
}) {
  const linked = useLocation({
    select: ({ hash }) => hash === "initiative-settings",
  });

  const [panel, setPanel] = useInitiativeSetting("panel");
  const settings = panel?.open ?? linked;
  const visited = panel?.visited ?? linked;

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
                setPanel({ visited: true, open: !settings });
              }}
            >
              Initiative settings
            </Button>
          ) : null
        }
      />
      <OutsideInitiative initiativeId={initiative.id} />
      {initiative.description ? (
        <p className="mb-3 max-w-prose whitespace-pre-wrap break-words text-sm">
          {initiative.description}
        </p>
      ) : null}
      {canManage && visited ? (
        <div
          id="initiative-settings"
          hidden={!settings}
          className="mb-4 max-w-(--page-narrow) space-y-3"
        >
          {editable ? <InitiativePeople initiative={initiative} /> : null}
          {editable ? <DetailsEditor initiative={initiative} /> : null}
          {editable && admin ? (
            <ChannelsEditor initiative={initiative} />
          ) : null}
          {admin && editable && initiative.fleetIds !== undefined ? (
            <InitiativeFleetSettings
              key={initiative.id}
              initiative={initiative}
            />
          ) : null}
          {admin && editable ? (
            <Button asChild size="sm" variant="outline">
              <Link to="/admin/access" search={{ initiative: initiative.id }}>
                Manage access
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
