import { useState } from "react";

import { Drawer } from "@/components/patterns/Drawer.tsx";
import { Button } from "@/components/ui/button.tsx";

import { PeopleFleetLink } from "./PeopleFleetLink.tsx";
import { PersonAccessLines } from "./PersonAccessLines.tsx";
import { ProjectAccessEditor } from "./ProjectAccessEditor.tsx";
import { StatusNotice } from "./StatusNotice.tsx";

import type { AccessPerson } from "./PersonAccessLines.tsx";
import type { AdminInitiative } from "@/integrations/admin/types.ts";

export interface PersonAccessDrawerProps {
  readonly open: boolean;
  readonly onOpenChange: (open: boolean) => void;
  readonly initialProjectId?: string;
  readonly person: AccessPerson;
  readonly initiatives: readonly AdminInitiative[];
  /** A role was saved; the sentence is for the page's notice. */
  readonly onChanged: (userId: string, message: string) => void;
  /** Where focus goes as the drawer closes (see `Drawer`). */
  readonly onCloseAutoFocus: (event: Event) => void;
}

/**
 * "Change" on the People table: one person's role in every initiative,
 * sub-initiatives under their parent. Each choice saves at once against
 * the roster version read, so a change made meanwhile is a conflict, not
 * an overwrite. Ownership is never offered: an owner is a contributor that
 * cannot be changed here.
 */
export function PersonAccessDrawer({
  open,
  onOpenChange,
  initialProjectId = "",
  person,
  initiatives,
  onChanged,
  onCloseAutoFocus,
}: PersonAccessDrawerProps) {
  const [status, setStatus] = useState<string | null>(null);

  return (
    <Drawer
      open={open}
      onOpenChange={onOpenChange}
      onCloseAutoFocus={onCloseAutoFocus}
      caption="Access"
      title={person.displayName}
      footer={
        <>
          <PeopleFleetLink subject={person.id} />
          <Button
            type="button"
            size="sm"
            onClick={() => {
              onOpenChange(false);
            }}
          >
            Done
          </Button>
        </>
      }
    >
      <div className="flex flex-col gap-4">
        <p className="text-muted-foreground">
          Changes save as you make them. Viewers read; contributors also change
          issues, comment and answer decisions put to them. A role covers
          sub-initiatives, and the nearest one wins. An owner is a contributor
          across their initiative, whatever its memberships say.
        </p>
        {status === null ? null : (
          <StatusNotice notice={{ tone: "success", text: status }} />
        )}
        <PersonAccessLines
          person={person}
          initiatives={initiatives}
          onSaving={() => {
            setStatus(null);
          }}
          onSaved={(message) => {
            setStatus(message);
            onChanged(person.id, message);
          }}
        />
        <ProjectAccessEditor
          initialProjectId={initialProjectId}
          personId={person.id}
          onSaved={(message) => {
            setStatus(message);
            onChanged(person.id, message);
          }}
        />
      </div>
    </Drawer>
  );
}
