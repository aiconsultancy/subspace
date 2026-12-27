import { useMemo } from "react";

import { DateText } from "@/components/patterns/DateText.tsx";
import { PersonChip } from "@/components/patterns/PersonChip.tsx";
import { ScrollRegion } from "@/components/patterns/ScrollRegion.tsx";
import { Button } from "@/components/ui/button.tsx";

import { AccessCell } from "./AccessCell.tsx";
import { buildInitiativeIndex } from "./roster.ts";

import {
  actionCellClass,
  cellClass,
  headCellClass,
  lineCellClass,
  noteClass,
  rowClass,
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

/**
 * Everyone who has signed in, with what each reaches.
 */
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
    <ScrollRegion
      label={label}
      className={`${scrollRegionClass} @container/people-table`}
    >
      <table className="w-full border-collapse text-left stacked:block">
        <thead className="stacked:sr-only">
          <tr>
            <th scope="col" className={`${headCellClass} min-w-48`}>
              Name
            </th>
            <th scope="col" className={`${headCellClass} min-w-60`}>
              Username
            </th>
            <th scope="col" className={`${headCellClass} min-w-48`}>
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
        <tbody className="stacked:block">
          {people.map((person) => {
            const grant = projectAccess?.get(person.id);
            const admin = adminIds.has(person.id);

            return (
              <tr
                key={person.id}
                className={`${rowClass} stacked:px-4 stacked:py-3`}
              >
                <td className={cellClass}>
                  <PersonChip person={{ name: person.displayName }} />
                </td>
                <td
                  className={`${lineCellClass} stacked:text-[13px] stacked:text-muted-foreground ${person.username ? "" : "stacked:sr-only"}`}
                >
                  {person.username ?? "—"}
                </td>
                <td className={lineCellClass}>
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
                <td
                  className={`${lineCellClass} whitespace-nowrap stacked:text-xs stacked:whitespace-normal stacked:text-muted-foreground stacked:before:content-['Last_active:_']`}
                >
                  {person.lastActiveAt === null ||
                  person.lastActiveAt === undefined ? (
                    "Never"
                  ) : (
                    <DateText value={person.lastActiveAt} />
                  )}
                </td>
                <td className={actionCellClass}>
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
            <tr className="stacked:block">
              <td
                colSpan={5}
                className="border-t border-line px-3 py-2.5 stacked:block"
              >
                Nobody matches that filter.
              </td>
            </tr>
          ) : null}
        </tbody>
      </table>
    </ScrollRegion>
  );
}
