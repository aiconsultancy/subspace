import { useRef, useState } from "react";

import { DiscardDialog } from "@/components/patterns/DiscardDialog.tsx";
import { Panel } from "@/components/patterns/Panel.tsx";
import { useDiscardGuard } from "@/components/patterns/use-discard-guard.ts";
import { compareNames } from "@/integrations/identity/identity.ts";

import { FleetGrantAdd } from "./FleetGrantAdd.tsx";
import { FleetGrantForm } from "./FleetGrantForm.tsx";
import { FleetGrantsTable } from "./FleetGrantsTable.tsx";
import { allMembers, grantSummary, sameGrant } from "./fleet-access.ts";

import type { FleetAccess } from "@/integrations/fleets/types.ts";
import type { GrantDraft } from "./fleet-access.ts";

interface FleetGrantsProps {
  readonly access: FleetAccess;
  readonly fleetId: string;
  readonly selfId: string;
  readonly initialSubject: string | undefined;
  readonly stale: boolean;
}

interface OpenRow {
  /** Whose row is open, or an empty string. */
  readonly subject: string;
  /** Its unsaved change. */
  readonly draft: GrantDraft | null;
}

/** The fleet's grants as a table, and the editor for the row that is open. */
export function FleetGrants({
  access,
  fleetId,
  selfId,
  initialSubject,
  stale,
}: FleetGrantsProps) {
  const [openRow, setOpenRow] = useState<OpenRow>({
    subject: initialSubject === allMembers ? "" : (initialSubject ?? ""),
    draft: null,
  });

  const { subject, draft } = openRow;
  const [busy, setBusy] = useState(false);
  const names = new Map(access.people.map(({ id, name }) => [id, name]));

  // Keep the numbers stable while this fleet is open, including after a revocation.
  const [former, setFormer] = useState<readonly string[]>([]);

  const added = access.grants
    .map((row) => row.subject)
    .filter(
      (id) => id !== allMembers && !names.has(id) && !former.includes(id),
    );

  const recipients = [...former, ...added];

  if (added.length > 0) setFormer(recipients);

  const nameOf = (id: string) =>
    id === allMembers
      ? "All members"
      : (names.get(id) ?? `Former member ${recipients.indexOf(id) + 1}`);

  const subjects = [...new Set([...names.keys(), ...recipients])].toSorted(
    (a, b) => compareNames(nameOf(a), nameOf(b)),
  );

  const selected =
    subject === allMembers || subjects.includes(subject) ? subject : "";

  const grantFor = (id: string) =>
    access.grants.find((row) => row.subject === id);

  const grant = grantFor(selected);

  // The open row stays without a grant: before one is given, or after it goes.
  const rows = [allMembers, ...subjects].filter(
    (id) => id === selected || grantFor(id) !== undefined,
  );

  const self = selected === selfId;

  const groupWouldIncreaseOwnAccess =
    selected === allMembers && access.role === null;

  const eligible =
    selected === allMembers
      ? !groupWouldIncreaseOwnAccess
      : names.has(selected) && (!self || grant !== undefined);

  const next = useRef("");

  function setDraft(change: GrantDraft | null) {
    setOpenRow((row) => ({ ...row, draft: change }));
  }

  const guard = useDiscardGuard({
    dirty:
      selected !== "" && draft !== null && !busy && !sameGrant(draft, grant),
    onDiscard: () => {
      setDraft(null);
    },
    onClose: () => {
      setOpenRow({ subject: next.current, draft: null });
    },
  });

  /** Opens this row, or none, in place of the one that is open. */
  function handleOpen(id: string) {
    next.current = id;
    guard.handleClose();
  }

  const editor = (
    <>
      {names.has(selected) &&
      access.grants.some((row) => row.subject === allMembers) ? (
        <p className="text-sm text-muted-foreground">
          This person also receives Observer access from the all-members grant.
        </p>
      ) : null}
      {groupWouldIncreaseOwnAccess || self ? (
        <p className="text-sm text-muted-foreground">
          Ask another fleet administrator to increase your own access.
        </p>
      ) : null}
      <FleetGrantForm
        fleetId={fleetId}
        subject={selected}
        name={nameOf(selected)}
        eligible={eligible}
        self={self}
        grant={grant}
        version={access.version}
        stale={stale}
        draft={draft}
        onDraft={setDraft}
        onBusy={setBusy}
      />
    </>
  );

  return (
    <Panel title="Fleet grants" headingLevel={2}>
      <FleetGrantsTable
        rows={rows}
        nameOf={nameOf}
        summaryOf={(id) => grantSummary(grantFor(id))}
        open={selected}
        busy={busy}
        onOpen={handleOpen}
      >
        {editor}
      </FleetGrantsTable>
      <FleetGrantAdd
        subjects={[
          allMembers,
          ...subjects.filter((id) => names.has(id)),
        ].filter((id) => !rows.includes(id))}
        nameOf={nameOf}
        unavailable={subject !== selected}
        busy={busy}
        onAdd={handleOpen}
      />
      <DiscardDialog
        guard={guard}
        question={
          // A refresh can take the person away while the question shows.
          selected === ""
            ? "Discard your changes?"
            : `Discard your changes for ${nameOf(selected)}?`
        }
      />
    </Panel>
  );
}
