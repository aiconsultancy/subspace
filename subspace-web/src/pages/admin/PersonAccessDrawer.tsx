import { useState } from "react";

import { DiscardFooter } from "@/components/patterns/DiscardFooter.tsx";
import { Drawer } from "@/components/patterns/Drawer.tsx";
import { useDiscardGuard } from "@/components/patterns/use-discard-guard.ts";
import { Button } from "@/components/ui/button.tsx";

import { PeopleFleetLink } from "./PeopleFleetLink.tsx";
import { PersonAccessLines } from "./PersonAccessLines.tsx";
import { PersonFleetAccess } from "./PersonFleetAccess.tsx";
import { ProjectAccessEditor } from "./ProjectAccessEditor.tsx";
import { StatusNotice } from "./StatusNotice.tsx";

import type { PersonAccessLinesProps } from "./PersonAccessLines.tsx";
import type { FleetDrafts } from "./PersonFleetAccess.tsx";

export interface PersonAccessDrawerProps {
  readonly open: boolean;
  readonly onOpenChange: (open: boolean) => void;
  readonly initialProjectId?: string;
  readonly person: PersonAccessLinesProps["person"];
  readonly initiatives: PersonAccessLinesProps["initiatives"];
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
 * cannot be changed here. A fleet role may ask before it saves.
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
  const [fleetDrafts, setFleetDrafts] = useState<FleetDrafts>({});

  const guard = useDiscardGuard({
    dirty: open && Object.values(fleetDrafts).some((draft) => draft !== null),
    onClose: () => {
      onOpenChange(false);
    },
  });

  function handleSaved(message: string) {
    setStatus(message);
    onChanged(person.id, message);
  }

  return (
    <Drawer
      open={open}
      onOpenChange={guard.handleClose}
      onCloseAutoFocus={onCloseAutoFocus}
      caption="Access"
      title={person.displayName}
      footer={
        guard.asking ? (
          <DiscardFooter
            question="Close without confirming the fleet change?"
            onKeep={guard.handleKeep}
            onDiscard={guard.handleDiscard}
          />
        ) : (
          <>
            <PeopleFleetLink subject={person.id} />
            <Button type="button" size="sm" onClick={guard.handleClose}>
              Done
            </Button>
          </>
        )
      }
    >
      <div className="flex flex-col gap-4 wrap-anywhere">
        <p>Changes save as you make them. If one asks first, confirm it.</p>
        <h3 className="font-semibold">Initiative access</h3>
        <p className="text-muted-foreground">
          The roles in an initiative: viewers read; contributors also change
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
          onSaved={handleSaved}
        />
        <ProjectAccessEditor
          initialProjectId={initialProjectId}
          personId={person.id}
          onSaved={handleSaved}
        />
        <PersonFleetAccess
          person={person}
          drafts={fleetDrafts}
          onDraft={(fleetId, draft) => {
            setStatus(null);
            setFleetDrafts((drafts) => ({ ...drafts, [fleetId]: draft }));
          }}
          onSaved={handleSaved}
        />
      </div>
    </Drawer>
  );
}
