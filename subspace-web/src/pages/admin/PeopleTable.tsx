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

/** A cell; in a narrow region, a row stacks into a block of lines. */
const stackedCellClass = `${cellClass} @max-people-table:border-t-0 @max-people-table:p-0`;

/** One that takes a line of its own there. */
const lineCellClass = `${stackedCellClass} @max-people-table:col-span-full`;

/*
 * Long values wrap, in columns wide enough to keep most words whole. The name
 * wraps in its chip: set on the cell, that would also break wide initials.
 */
const nameClass = "@people-table:min-w-48";
const usernameClass = "wrap-anywhere @people-table:min-w-60";
const accessClass = "wrap-anywhere @people-table:min-w-48";

/**
 * Everyone who has signed in, with what each reaches. In a narrow region each
 * row stacks: the name and its action, then a line for each other column.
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
    <ScrollRegion label={label} className={scrollRegionClass}>
      <table className="w-full border-collapse text-left @max-people-table:block">
        <thead className="@max-people-table:sr-only">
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
        <tbody className="@max-people-table:block">
          {people.map((person) => {
            const grant = projectAccess?.get(person.id);
            const admin = adminIds.has(person.id);

            return (
              <tr
                key={person.id}
                className="@max-people-table:grid @max-people-table:grid-cols-[minmax(0,1fr)_auto] @max-people-table:items-center @max-people-table:gap-x-3 @max-people-table:gap-y-1.5 @max-people-table:border-t @max-people-table:border-line @max-people-table:px-4 @max-people-table:py-3"
              >
                <td className={`${stackedCellClass} ${nameClass}`}>
                  <PersonChip person={{ name: person.displayName }} wrap />
                </td>
                <td
                  className={`${lineCellClass} ${usernameClass} @max-people-table:text-[13px] @max-people-table:text-muted-foreground ${person.username ? "" : "@max-people-table:sr-only"}`}
                >
                  {person.username ?? "—"}
                </td>
                <td className={`${lineCellClass} ${accessClass}`}>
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
                  className={`${lineCellClass} whitespace-nowrap @max-people-table:text-xs @max-people-table:text-muted-foreground @max-people-table:before:content-['Last_active:_']`}
                >
                  {person.lastActiveAt === null ||
                  person.lastActiveAt === undefined ? (
                    "Never"
                  ) : (
                    <DateText value={person.lastActiveAt} />
                  )}
                </td>
                <td
                  className={`${stackedCellClass} text-right @max-people-table:col-start-2 @max-people-table:row-start-1`}
                >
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
            <tr className="@max-people-table:block">
              <td
                colSpan={5}
                className={`${cellClass} @max-people-table:block`}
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
