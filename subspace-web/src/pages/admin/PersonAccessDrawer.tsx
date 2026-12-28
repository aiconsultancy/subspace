import { useCallback, useEffect, useRef, useState } from "react";

import { DiscardFooter } from "@/components/patterns/DiscardFooter.tsx";
import { Drawer } from "@/components/patterns/Drawer.tsx";
import { useDiscardGuard } from "@/components/patterns/use-discard-guard.ts";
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
  /** A role was refused once the panel no longer shows its row to say so. */
  readonly onRefused: (message: string) => void;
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
  onRefused,
  onCloseAutoFocus,
}: PersonAccessDrawerProps) {
  const [status, setStatus] = useState<string | null>(null);
  const [waiting, setWaiting] = useState(0);
  const [round, setRound] = useState(0);
  const shown = useRef(false);

  // The rows stay while the panel slides away, too briefly to be read.
  useEffect(() => {
    shown.current = open;

    return () => {
      shown.current = false;
    };
  }, [open]);

  const guard = useDiscardGuard({
    dirty: waiting > 0,
    // Leaving may lead to this page again, with the panel still open.
    onDiscard: () => {
      setRound(round + 1);
    },
    onClose: () => {
      onOpenChange(false);
    },
  });

  const panel = {
    // The next choice, and saving it, ends what was said of the last one.
    onWaiting: useCallback((count: (waiting: number) => number) => {
      setStatus(null);
      setWaiting(count);
    }, []),
    onSaved: (message: string) => {
      setStatus(message);
      onChanged(person.id, message);
    },
    onRefused: (message: string) => {
      if (!shown.current) onRefused(message);
    },
  };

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
            question="Discard changes that are not confirmed?"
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
      <div key={round} className="flex flex-col gap-4">
        <p className="text-muted-foreground">
          Confirm each change to save it. Viewers read; contributors also change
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
          panel={panel}
        />
        <ProjectAccessEditor
          initialProjectId={initialProjectId}
          personId={person.id}
          personName={person.displayName}
          panel={panel}
        />
      </div>
    </Drawer>
  );
}
