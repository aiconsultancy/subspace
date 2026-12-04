import { PersonChip } from "@/components/patterns/PersonChip.tsx";
import { Button } from "@/components/ui/button.tsx";
import { membershipRoles, roleLabels } from "@/integrations/admin/roster.ts";

import { RemoveControl } from "./RemoveControl.tsx";
import {
  cellClass,
  headCellClass,
  noteClass,
  scrollRegionClass,
  selectClass,
} from "./styles.ts";

import type {
  AccessRows,
  InheritedMember,
} from "@/integrations/admin/roster.ts";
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
  /** The heading that names the scrolling region. */
  /** The scroll region's name. */
  readonly label: string;
  readonly onRole: (member: RosterMember, role: MembershipRole) => void;
  readonly onRemove: (member: RosterMember) => void;
  readonly onSetHere: (member: InheritedMember) => void;
}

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
    <section
      aria-label={label}
      // It scrolls sideways on narrow screens, so keyboard users must reach it.
      // oxlint-disable-next-line jsx-a11y/no-noninteractive-tabindex
      tabIndex={0}
      className={scrollRegionClass}
    >
      <table className="w-full border-collapse text-left">
        <thead>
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
        <tbody>
          {rows.owners.map((row) => (
            <tr key={`owner-${row.userId}`}>
              <td className={cellClass}>
                <PersonChip person={{ name: nameOf(row.userId) }} />
              </td>
              <td className={cellClass}>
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
              <td className={`${cellClass} text-right`}>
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
              <tr key={`member-${member.userId}`}>
                <td className={cellClass}>
                  <PersonChip person={{ name: member.displayName }} />
                </td>
                <td className={cellClass}>
                  <label htmlFor={selectId} className="sr-only">
                    Role for {member.displayName}
                  </label>
                  <select
                    id={selectId}
                    className={`${selectClass} min-[521px]:min-w-[150px]`}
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
                  </select>
                  {replaces === null ? null : (
                    <div id={noteId} className={`${noteClass} mt-1`}>
                      Set here. Replaces {roleLabels[replaces.role]} from{" "}
                      {replaces.from.name}.
                    </div>
                  )}
                </td>
                <td className={`${cellClass} text-right`}>{remove(member)}</td>
              </tr>
            );
          })}
          {rows.inherited.map((member) => (
            <tr key={`inherited-${member.userId}`}>
              <td className={cellClass}>
                <PersonChip person={{ name: member.displayName }} />
              </td>
              <td className={cellClass}>
                {roleLabels[member.role]}{" "}
                <span className={noteClass}>· from {member.from.name}</span>
              </td>
              <td className={`${cellClass} text-right`}>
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
    </section>
  );
}
