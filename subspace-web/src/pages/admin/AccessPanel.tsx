import { panelFrameClass } from "@/components/patterns/classes.ts";
import { Button } from "@/components/ui/button.tsx";

import { AccessPanelBody } from "./AccessPanelBody.tsx";

import type { AccessPageState } from "./use-access-page.ts";
import type { AdminInitiative } from "@/integrations/admin/types.ts";

export interface AccessPanelProps {
  readonly page: AccessPageState;
  readonly initiative: AdminInitiative;
}

/** One initiative: its projects, where it sits, its owner and its members. */
export function AccessPanel({ page, initiative }: AccessPanelProps) {
  const { parent, nameOf } = page;
  const { roster, rows } = page.rosters;
  const names = page.projectNames(initiative.id);

  const ownersAbove = (rows?.owners ?? [])
    .flatMap((row) =>
      row.from === null
        ? []
        : [
            `${nameOf(row.userId)} owns ${row.from.name}, so is a contributor here.`,
          ],
    )
    .join(" ");

  return (
    <section aria-labelledby="initiative-h" className={panelFrameClass}>
      <div className="flex flex-wrap items-start justify-between gap-x-4 gap-y-3 p-4 sm:p-5">
        <div className="flex min-w-0 flex-col gap-1.5 text-[13px] text-muted-foreground">
          <h2 id="initiative-h" className="text-lg font-semibold text-strong">
            {initiative.name}
          </h2>
          <p>Projects: {names === "" ? "No projects yet" : names}</p>
          {parent === null ? null : (
            <p>
              Sub-initiative of {parent.name}. {parent.name}’s members reach it
              with their role there, unless a role is set here.
              {ownersAbove === "" ? null : ` ${ownersAbove}`}
            </p>
          )}
          {roster === null ? null : (
            <p>
              Owner: {nameOf(roster.ownerId)}. An owner is a contributor across
              the initiative and its sub-initiatives, and no membership changes
              that.
            </p>
          )}
        </div>
        {roster === null ? null : (
          <Button
            type="button"
            size="sm"
            variant="outline"
            onClick={() => {
              page.handleGive(null);
            }}
          >
            Add person
          </Button>
        )}
      </div>
      <div className="px-4 sm:px-5">
        <AccessPanelBody page={page} initiative={initiative} />
      </div>
      <p className="p-4 pt-3 text-xs text-muted-foreground sm:px-5">
        Viewers read, follow issues and choose their notifications. Contributors
        also change issues, comments, to-dos, documents, project updates and
        milestones, log decisions and answer decisions put to people. A
        membership covers sub-initiatives, and the nearest one wins. An owner is
        a contributor across their initiative, whatever its memberships say.
        Administrators see every initiative and are set outside this app, so
        they are not listed here.
      </p>
    </section>
  );
}
