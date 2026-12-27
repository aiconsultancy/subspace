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
const stackedCellClass = `${cellClass} @max-[720px]:border-t-0 @max-[720px]:p-0`;

/** One that takes a line of its own there. */
const lineCellClass = `${stackedCellClass} @max-[720px]:col-span-full`;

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
      <table className="w-full border-collapse text-left @max-[720px]:block">
        <thead className="@max-[720px]:sr-only">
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
        <tbody className="@max-[720px]:block">
          {people.map((person) => {
            const grant = projectAccess?.get(person.id);
            const admin = adminIds.has(person.id);

            return (
              <tr
                key={person.id}
                className="@max-[720px]:grid @max-[720px]:grid-cols-[minmax(0,1fr)_auto] @max-[720px]:items-center @max-[720px]:gap-x-3 @max-[720px]:gap-y-1.5 @max-[720px]:border-t @max-[720px]:border-line @max-[720px]:px-4 @max-[720px]:py-3"
              >
                <td className={stackedCellClass}>
                  <PersonChip person={{ name: person.displayName }} />
                </td>
                <td
                  className={`${lineCellClass} wrap-anywhere @max-[720px]:text-[13px] @max-[720px]:text-muted-foreground ${person.username ? "" : "@max-[720px]:hidden"}`}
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
                  className={`${lineCellClass} whitespace-nowrap @max-[720px]:text-xs @max-[720px]:text-muted-foreground @max-[720px]:before:content-['Last_active:_']`}
                >
                  {person.lastActiveAt === null ||
                  person.lastActiveAt === undefined ? (
                    "Never"
                  ) : (
                    <DateText value={person.lastActiveAt} />
                  )}
                </td>
                <td
                  className={`${stackedCellClass} text-right @max-[720px]:col-start-2 @max-[720px]:row-start-1`}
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
