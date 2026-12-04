import { DateText } from "@/components/patterns/DateText.tsx";
import { PersonChip } from "@/components/patterns/PersonChip.tsx";
import { Button } from "@/components/ui/button.tsx";

import { AccessCell } from "./AccessCell.tsx";

import { cellClass, headCellClass, scrollRegionClass } from "./styles.ts";

import type { InitiativeName } from "@/integrations/admin/roster.ts";
import type { PersonRow } from "@/integrations/admin/types.ts";

export interface PeopleTableProps {
  readonly people: readonly PersonRow[];
  readonly initiatives: readonly InitiativeName[];
  /** Administrators this page can recognise (only you: the API flags none). */
  readonly adminIds: ReadonlySet<string>;
  /** The API serves access: show the Access and actions columns. */
  readonly served: boolean;
  /** The heading that names the scrolling region. */
  /** The scroll region's name. */
  readonly label: string;
  readonly onChange: (person: PersonRow) => void;
}

/** Everyone who has signed in, with what each reaches. */
export function PeopleTable({
  people,
  initiatives,
  adminIds,
  served,
  label,
  onChange,
}: PeopleTableProps) {
  const columns = served ? 5 : 3;

  return (
    <section
      aria-label={label}
      // It scrolls sideways on narrow screens, so keyboard users must reach it.
      // oxlint-disable-next-line jsx-a11y/no-noninteractive-tabindex
      tabIndex={0}
      className={scrollRegionClass}
    >
      <table className="w-full min-w-[720px] border-collapse text-left">
        <thead>
          <tr>
            <th scope="col" className={headCellClass}>
              Name
            </th>
            <th scope="col" className={headCellClass}>
              Username
            </th>
            {served ? (
              <th scope="col" className={headCellClass}>
                Access
              </th>
            ) : null}
            <th scope="col" className={headCellClass}>
              Last active
            </th>
            {served ? (
              <th scope="col" className={headCellClass}>
                <span className="sr-only">Actions</span>
              </th>
            ) : null}
          </tr>
        </thead>
        <tbody>
          {people.map((person) => {
            const admin = adminIds.has(person.id);

            return (
              <tr key={person.id}>
                <td className={cellClass}>
                  <PersonChip person={{ name: person.displayName }} />
                </td>
                <td className={cellClass}>{person.username ?? "—"}</td>
                {served ? (
                  <td className={cellClass}>
                    <AccessCell
                      person={person}
                      initiatives={initiatives}
                      admin={admin}
                    />
                  </td>
                ) : null}
                <td className={`${cellClass} whitespace-nowrap`}>
                  {person.lastActiveAt === null ||
                  person.lastActiveAt === undefined ? (
                    "Never"
                  ) : (
                    <DateText value={person.lastActiveAt} />
                  )}
                </td>
                {served ? (
                  <td className={`${cellClass} text-right`}>
                    {admin ? null : (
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
                ) : null}
              </tr>
            );
          })}
          {people.length === 0 ? (
            <tr>
              <td colSpan={columns} className={cellClass}>
                Nobody matches that filter.
              </td>
            </tr>
          ) : null}
        </tbody>
      </table>
    </section>
  );
}
