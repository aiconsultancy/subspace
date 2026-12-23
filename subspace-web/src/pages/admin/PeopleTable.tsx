import { useMemo } from "react";

import { DateText } from "@/components/patterns/DateText.tsx";
import { PersonChip } from "@/components/patterns/PersonChip.tsx";
import { ScrollRegion } from "@/components/patterns/ScrollRegion.tsx";
import { Button } from "@/components/ui/button.tsx";

import { AccessCell } from "./AccessCell.tsx";
import { buildInitiativeIndex } from "./roster.ts";

import {
  cellClass,
  headCellClass,
  noteClass,
  scrollRegionClass,
} from "./styles.ts";

import type { ProjectAccess } from "./project-access.ts";
import type { InitiativeIndex } from "./roster.ts";
import type { InitiativeName, PersonRow } from "@/integrations/admin/types.ts";

export interface PeopleTableProps {
  readonly projectAccess: ReadonlyMap<string, ProjectAccess> | null;
  readonly people: readonly PersonRow[];
  readonly initiatives: readonly InitiativeName[] | InitiativeIndex;
  /** Administrators in the organisation's roster. */
  readonly adminIds: ReadonlySet<string>;
  readonly readOnlyAdminIds: ReadonlySet<string>;
  /** The scroll region's name. */
  readonly label: string;
  readonly onChange: (person: PersonRow) => void;
}

/** Everyone who has signed in, with what each reaches. */
export function PeopleTable({
  projectAccess,
  people,
  initiatives,
  adminIds,
  readOnlyAdminIds,
  label,
  onChange,
}: PeopleTableProps) {
  const initiativeIndex = useMemo(
    () =>
      Array.isArray(initiatives)
        ? buildInitiativeIndex(initiatives)
        : initiatives,
    [initiatives],
  );

  return (
    <ScrollRegion label={label} className={scrollRegionClass}>
      <table className="w-full min-w-[720px] border-collapse text-left">
        <thead>
          <tr>
            <th scope="col" className={headCellClass}>
              Name
            </th>
            <th scope="col" className={headCellClass}>
              Username
            </th>
            <th scope="col" className={headCellClass}>
              {projectAccess ? "Effective access" : "Access"}
            </th>
            <th scope="col" className={headCellClass}>
              Last active
            </th>
            <th scope="col" className={headCellClass}>
              <span className="sr-only">Actions</span>
            </th>
          </tr>
        </thead>
        <tbody>
          {people.map((person) => {
            const grant = projectAccess?.get(person.id);
            const admin = adminIds.has(person.id);

            return (
              <tr key={person.id}>
                <td className={cellClass}>
                  <PersonChip person={{ name: person.displayName }} />
                </td>
                <td className={cellClass}>{person.username ?? "—"}</td>
                <td className={cellClass}>
                  {grant ? (
                    <>
                      <strong>{grant.role}</strong>
                      {grant.note ? (
                        <div className={noteClass}>{grant.note}</div>
                      ) : null}
                    </>
                  ) : (
                    <AccessCell
                      person={person}
                      initiatives={initiativeIndex}
                      admin={admin}
                    />
                  )}
                </td>
                <td className={`${cellClass} whitespace-nowrap`}>
                  {person.lastActiveAt === null ||
                  person.lastActiveAt === undefined ? (
                    "Never"
                  ) : (
                    <DateText value={person.lastActiveAt} />
                  )}
                </td>
                <td className={`${cellClass} text-right`}>
                  {readOnlyAdminIds.has(person.id) ? null : (
                    <Button
                      type="button"
                      size="sm"
                      variant="ghost"
                      aria-label={`Change access for ${person.displayName}`}
                      onClick={() => {
                        onChange(person);
                      }}
                    >
                      Change
                    </Button>
                  )}
                </td>
              </tr>
            );
          })}
          {people.length === 0 ? (
            <tr>
              <td colSpan={5} className={cellClass}>
                Nobody matches that filter.
              </td>
            </tr>
          ) : null}
        </tbody>
      </table>
    </ScrollRegion>
  );
}
