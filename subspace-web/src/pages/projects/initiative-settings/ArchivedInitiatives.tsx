import { Link } from "@tanstack/react-router";
import { useState } from "react";

import { Panel } from "@/components/patterns/Panel.tsx";
import { ProblemState } from "@/components/patterns/ProblemState.tsx";
import { RefreshNotice } from "@/components/patterns/RefreshNotice.tsx";
import { Button } from "@/components/ui/button.tsx";
import { useIdentity } from "@/integrations/identity/queries.ts";
import { useInitiatives } from "@/integrations/initiatives/queries.ts";
import { toApiError } from "@/lib/api/errors.ts";

import { canManageInitiative } from "./permissions.ts";

/** Archive links remain available after an initiative leaves the active tree. */
export function ArchivedInitiatives() {
  const { me } = useIdentity();
  const [open, setOpen] = useState(false);

  const discoverable =
    me.kind === "human" &&
    (me.isAdmin || me.initiativeAccessMode === "organisation");

  const directory = useInitiatives({
    includeArchived: true,
    enabled: open && discoverable,
  });

  const archived =
    directory.data?.filter(
      (item) => item.archived && canManageInitiative(me, item),
    ) ?? [];

  if (!discoverable) return null;

  return (
    <>
      <Button
        type="button"
        className="mt-4"
        size="sm"
        variant="outline"
        aria-expanded={open}
        onClick={() => {
          setOpen(!open);
        }}
      >
        Archived initiatives
      </Button>
      {open ? (
        <Panel title="Archived initiatives" headingLevel={2} className="mt-3">
          <RefreshNotice failed={directory.isRefetchError} />
          {directory.data === undefined && directory.error ? (
            <ProblemState
              error={toApiError(directory.error)}
              what="initiative list"
              onRetry={() => {
                void directory.refetch();
              }}
            />
          ) : null}
          {directory.isPending ? (
            <output aria-busy="true">Loading archived initiatives…</output>
          ) : null}
          {directory.data && archived.length === 0 ? (
            <p className="text-sm">No archived initiatives.</p>
          ) : null}
          {archived.length > 0 ? (
            <ul className="space-y-2">
              {archived.map((item) => (
                <li key={item.id} className="text-sm">
                  <Link to="/projects" search={{ initiative: item.id }}>
                    {[...item.path.map(({ name }) => name), item.name].join(
                      " / ",
                    )}
                  </Link>
                </li>
              ))}
            </ul>
          ) : null}
        </Panel>
      ) : null}
    </>
  );
}
