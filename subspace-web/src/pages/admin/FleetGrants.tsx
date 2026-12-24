import { useState } from "react";

import { FormField } from "@/components/patterns/FormField.tsx";
import { Panel } from "@/components/patterns/Panel.tsx";
import { NativeSelect } from "@/components/ui/input.tsx";
import { compareNames } from "@/integrations/identity/identity.ts";

import { FleetGrantForm } from "./FleetGrantForm.tsx";
import { allMembers, grantSummary } from "./fleet-access.ts";

import type { FleetAccess } from "@/integrations/fleets/types.ts";

interface FleetGrantsProps {
  readonly access: FleetAccess;
  readonly fleetId: string;
  readonly selfId: string;
  readonly initialSubject: string | undefined;
  readonly stale: boolean;
}

/** The current grants and the editor for one eligible person or all members. */
export function FleetGrants({
  access,
  fleetId,
  selfId,
  initialSubject,
  stale,
}: FleetGrantsProps) {
  const [subject, setSubject] = useState(
    initialSubject === allMembers ? "" : (initialSubject ?? ""),
  );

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

  const subjects = [
    ...new Set([
      ...names.keys(),
      ...access.grants.map((grant) => grant.subject),
    ]),
  ]
    .filter((id) => id !== allMembers)
    .toSorted((a, b) => compareNames(nameOf(a), nameOf(b)));

  const selected =
    subject === allMembers || subjects.includes(subject) ? subject : "";

  const grant = access.grants.find((row) => row.subject === selected);
  const self = selected === selfId;

  const groupWouldIncreaseOwnAccess =
    selected === allMembers && access.role === null;

  const eligible =
    selected === allMembers
      ? !groupWouldIncreaseOwnAccess
      : names.has(selected) && (!self || grant !== undefined);

  return (
    <Panel title="Fleet grants" headingLevel={2}>
      {access.grants.length === 0 ? (
        <p className="text-sm text-muted-foreground">
          This fleet has no grants.
        </p>
      ) : (
        <ul
          aria-label="Current fleet grants"
          className="divide-y divide-line border-y border-line"
        >
          {access.grants.map((row) => (
            <li
              key={row.subject}
              className="flex flex-wrap justify-between gap-x-3 py-2 text-sm"
            >
              <span className="break-all font-medium text-strong">
                {nameOf(row.subject)}
              </span>
              <span className="text-muted-foreground">{grantSummary(row)}</span>
            </li>
          ))}
        </ul>
      )}
      <FormField
        id="fleet-access-subject"
        label="Grant recipient"
        className="max-w-sm"
      >
        <NativeSelect
          id="fleet-access-subject"
          value={selected}
          disabled={busy}
          onChange={(event) => {
            setSubject(event.target.value);
          }}
        >
          {selected === "" ? (
            <option value="" disabled>
              {subject === ""
                ? "Choose a recipient"
                : "Recipient unavailable. Choose a recipient."}
            </option>
          ) : null}
          <option value={allMembers}>All members</option>
          {subjects.map((id) => (
            <option key={id} value={id}>
              {nameOf(id)}
            </option>
          ))}
        </NativeSelect>
      </FormField>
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
        key={selected}
        fleetId={fleetId}
        subject={selected}
        name={selected === "" ? "" : nameOf(selected)}
        eligible={eligible}
        self={self}
        grant={grant}
        version={access.version}
        stale={stale}
        onBusy={setBusy}
      />
    </Panel>
  );
}
