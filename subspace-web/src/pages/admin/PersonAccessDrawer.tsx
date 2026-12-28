import { useEffect, useLayoutEffect, useRef, useState } from "react";

import { DiscardFooter } from "@/components/patterns/DiscardFooter.tsx";
import { Drawer } from "@/components/patterns/Drawer.tsx";
import { useDiscardGuard } from "@/components/patterns/use-discard-guard.ts";
import { Button } from "@/components/ui/button.tsx";

import { PeopleFleetLink } from "./PeopleFleetLink.tsx";
import { PersonAccessLines } from "./PersonAccessLines.tsx";
import { PersonFleetAccess } from "./PersonFleetAccess.tsx";
import { ProjectAccessEditor } from "./ProjectAccessEditor.tsx";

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
 * sub-initiatives under their parent. Once confirmed, a choice saves against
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
  const [waiting, setWaiting] = useState(0);
  const [round, setRound] = useState(0);
  const shown = useRef(open);
  const dropped = useRef(-1);

  // The rows stay while the panel slides away, and ask this as they go.
  useLayoutEffect(() => {
    shown.current = open;
  }, [open]);

  const guard = useDiscardGuard({
    dirty: waiting > 0,
    // Leaving may lead to this page again, with the panel still open.
    onDiscard: () => {
      dropped.current = round;
      setRound(round + 1);
    },
    onClose: () => {
      onOpenChange(false);
    },
  });

  const { asking, handleKeep } = guard;

  // Its rows were confirmed meanwhile, so there is nothing left to discard.
  useEffect(() => {
    if (asking && waiting === 0) handleKeep();
  }, [asking, waiting, handleKeep]);

  const panel = {
    onWaiting: setWaiting,
    onSaved: (message: string) => {
      onChanged(person.id, message);
    },
    isOpen: () => shown.current && dropped.current !== round,
  };

  return (
    <Drawer
      open={open}
      onOpenChange={guard.handleClose}
      onCloseAutoFocus={onCloseAutoFocus}
      caption="Access"
      title={person.displayName}
      footer={
        asking ? (
          <DiscardFooter
            question="Discard changes that are not confirmed?"
            onKeep={handleKeep}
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
      <div key={round} className="flex flex-col gap-4 wrap-anywhere">
        <p>Confirm each change to save it.</p>
        <h3 className="font-semibold">Initiative access</h3>
        <p className="text-muted-foreground">
          The roles in an initiative: viewers read; contributors also change
          issues, comment and answer decisions put to them. A role covers
          sub-initiatives, and the nearest one wins. An owner is a contributor
          across their initiative, whatever its memberships say.
        </p>
        <PersonAccessLines
          person={person}
          initiatives={initiatives}
          panel={panel}
        />
        <ProjectAccessEditor
          initialProjectId={initialProjectId}
          personId={person.id}
          personName={person.displayName}
          panel={panel}
        />
        <PersonFleetAccess person={person} panel={panel} />
      </div>
    </Drawer>
  );
}
