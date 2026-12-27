import { NativeSelect } from "@/components/ui/input.tsx";
import { PersonChip } from "@/components/patterns/PersonChip.tsx";
import { ScrollRegion } from "@/components/patterns/ScrollRegion.tsx";
import { Button } from "@/components/ui/button.tsx";
import { membershipRoles, roleLabels } from "./roster.ts";

import { RemoveControl } from "./RemoveControl.tsx";
import {
  cellClass,
  headCellClass,
  noteClass,
  scrollRegionClass,
} from "./styles.ts";

import type { AccessRows, InheritedMember } from "./roster.ts";
import type {
  MembershipRole,
  RosterMember,
} from "@/integrations/admin/types.ts";

export interface AccessMembersProps {
  readonly rows: AccessRows;
  /** The roster version shown; a newer roster cancels an open "Remove?". */
  readonly readKey: string | number;
  /** The person whose change is saving. */
  readonly busy: string | null;
  /** A name for owners, whom rosters list by ID only. */
  readonly nameOf: (userId: string) => string;
  /** The scroll region's name. */
  readonly label: string;
  readonly onRole: (member: RosterMember, role: MembershipRole) => void;
  readonly onRemove: (member: RosterMember) => void;
  readonly onSetHere: (member: InheritedMember) => void;
}

/**
 * In a narrow region a row stacks: person and action, then the role. The
 * person keeps some room while the action asks "Remove <person>?".
 */
const rowClass =
  "@max-members-table:grid @max-members-table:grid-cols-[minmax(9rem,1fr)_auto] @max-members-table:items-center @max-members-table:gap-x-3 @max-members-table:gap-y-1.5 @max-members-table:border-t @max-members-table:border-line @max-members-table:py-2.5";

const stackedCellClass = `${cellClass} @max-members-table:border-t-0 @max-members-table:p-0`;

/** The name wraps in its chip: set here, that would break wide initials. */
const personCellClass = `${stackedCellClass} @members-table:min-w-48`;
const roleCellClass = `${stackedCellClass} wrap-anywhere @max-members-table:col-span-full`;
const actionCellClass = `${stackedCellClass} text-right wrap-anywhere @max-members-table:col-start-2 @max-members-table:row-start-1`;

/**
 * One initiative's people by the access rule: owners above (contributors
 * that cannot be changed here), roles set here with a select and Remove,
 * and people who reach it from above with "Set a role here".
 */
export function AccessMembers({
  rows,
  readKey,
  busy,
  nameOf,
  label,
  onRole,
  onRemove,
  onSetHere,
}: AccessMembersProps) {
  const remove = (member: RosterMember) => (
    <RemoveControl
      key={`${member.userId}-${readKey}`}
      name={member.displayName}
      busy={busy === member.userId}
      onRemove={() => {
        onRemove(member);
      }}
    />
  );

  return (
    <ScrollRegion label={label} className={scrollRegionClass}>
      <table className="w-full border-collapse text-left @max-members-table:block">
        <thead className="@max-members-table:sr-only">
          <tr>
            <th scope="col" className={headCellClass}>
              Person
            </th>
            <th scope="col" className={headCellClass}>
              Role
            </th>
            <th scope="col" className={headCellClass}>
              <span className="sr-only">Actions</span>
            </th>
          </tr>
        </thead>
        <tbody className="@max-members-table:block">
          {rows.owners.map((row) => (
            <tr key={`owner-${row.userId}`} className={rowClass}>
              <td className={personCellClass}>
                <PersonChip person={{ name: nameOf(row.userId) }} wrap />
              </td>
              <td className={roleCellClass}>
                Contributor{" "}
                <span className={noteClass}>
                  ·{" "}
                  {row.from === null
                    ? "as its owner"
                    : `as owner of ${row.from.name}`}
                  . Can’t be changed here.
                </span>
                {row.member === null ? null : (
                  <div className={noteClass}>
                    {roleLabels[row.member.role]} set here doesn’t apply.
                  </div>
                )}
              </td>
              <td className={actionCellClass}>
                {row.member !== null && row.from !== null
                  ? remove(row.member)
                  : null}
              </td>
            </tr>
          ))}
          {rows.members.map(({ member, replaces }) => {
            const selectId = `role-${member.userId}`;
            const noteId = `replaces-${member.userId}`;

            return (
              <tr key={`member-${member.userId}`} className={rowClass}>
                <td className={personCellClass}>
                  <PersonChip person={{ name: member.displayName }} wrap />
                </td>
                <td className={roleCellClass}>
                  <label htmlFor={selectId} className="sr-only">
                    Role for {member.displayName}
                  </label>
                  <NativeSelect
                    id={selectId}
                    className="min-[521px]:min-w-[150px]"
                    value={member.role}
                    disabled={busy === member.userId}
                    aria-describedby={replaces === null ? undefined : noteId}
                    onChange={(event) => {
                      const role = membershipRoles.find(
                        (item) => item === event.target.value,
                      );

                      if (role !== undefined) onRole(member, role);
                    }}
                  >
                    {membershipRoles.map((role) => (
                      <option key={role} value={role}>
                        {roleLabels[role]}
                      </option>
                    ))}
                  </NativeSelect>
                  {replaces === null ? null : (
                    <div id={noteId} className={`${noteClass} mt-1`}>
                      Set here. Replaces {roleLabels[replaces.role]} from{" "}
                      {replaces.from.name}.
                    </div>
                  )}
                </td>
                <td className={actionCellClass}>{remove(member)}</td>
              </tr>
            );
          })}
          {rows.inherited.map((member) => (
            <tr key={`inherited-${member.userId}`} className={rowClass}>
              <td className={personCellClass}>
                <PersonChip person={{ name: member.displayName }} wrap />
              </td>
              <td className={roleCellClass}>
                {roleLabels[member.role]}{" "}
                <span className={noteClass}>· from {member.from.name}</span>
              </td>
              <td className={actionCellClass}>
                <Button
                  type="button"
                  size="sm"
                  variant="ghost"
                  aria-label={`Set a role here for ${member.displayName}`}
                  onClick={() => {
                    onSetHere(member);
                  }}
                >
                  Set a role here
                </Button>
              </td>
            </tr>
          ))}
        </tbody>
      </table>
    </ScrollRegion>
  );
}
