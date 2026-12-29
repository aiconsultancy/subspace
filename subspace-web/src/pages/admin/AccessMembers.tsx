import { PersonChip } from "@/components/patterns/PersonChip.tsx";
import { ScrollRegion } from "@/components/patterns/ScrollRegion.tsx";
import { Button } from "@/components/ui/button.tsx";
import { roleLabels, roleOptions, rosterWriteProblem } from "./roster.ts";

import { RemoveControl } from "./RemoveControl.tsx";
import { RoleSelect } from "./RoleSelect.tsx";
import {
  actionCellClass,
  cellClass,
  headCellClass,
  lineCellClass,
  noteClass,
  rowClass,
  scrollRegionClass,
} from "./styles.ts";

import type { AccessRows, InheritedMember } from "./roster.ts";
import type {
  MembershipRole,
  RosterMember,
} from "@/integrations/admin/types.ts";
import type { ApiError } from "@/lib/api/errors.ts";

export interface AccessMembersProps {
  readonly rows: AccessRows;
  /** The roster version shown; a newer roster cancels an open "Remove?". */
  readonly readKey: string | number;
  /** True while this person's change is saved, whichever page sent it. */
  readonly isSaving: (userId: string) => boolean;
  /** The latest members could not be read. */
  readonly stale: boolean;
  /** A name for owners, whom rosters list by ID only. */
  readonly nameOf: (userId: string) => string;
  /** The initiative's name. */
  readonly initiative: string;
  readonly onRole: (
    member: RosterMember,
    role: MembershipRole,
  ) => Promise<ApiError | null>;
  readonly onRemove: (member: RosterMember) => void;
  readonly onSetHere: (member: InheritedMember) => void;
  /** False once this person left the row, or removes the member. */
  readonly isOpen: (member: RosterMember) => boolean;
}

const memberRowClass = `${rowClass} stacked:py-2.5`;

/**
 * One initiative's people by the access rule: owners above (contributors
 * that cannot be changed here), roles set here with a select and Remove,
 * and people who reach it from above with "Set a role here".
 */
export function AccessMembers({
  rows,
  readKey,
  isSaving,
  stale,
  nameOf,
  initiative,
  onRole,
  onRemove,
  onSetHere,
  isOpen,
}: AccessMembersProps) {
  const remove = (member: RosterMember) => (
    <RemoveControl
      key={`${member.userId}-${readKey}`}
      name={member.displayName}
      busy={isSaving(member.userId)}
      onRemove={() => {
        onRemove(member);
      }}
    />
  );

  return (
    <ScrollRegion
      label={`Members of ${initiative}`}
      className={`${scrollRegionClass} @container/members-table`}
    >
      <table className="w-full border-collapse text-left stacked:block">
        <thead className="stacked:sr-only">
          <tr>
            <th scope="col" className={`${headCellClass} min-w-48`}>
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
        <tbody className="stacked:block">
          {rows.owners.map((row) => (
            <tr key={`owner-${row.userId}`} className={memberRowClass}>
              <td className={cellClass}>
                <PersonChip person={{ name: nameOf(row.userId) }} />
              </td>
              <td className={lineCellClass}>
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
              <tr key={`member-${member.userId}`} className={memberRowClass}>
                <td className={cellClass}>
                  <PersonChip person={{ name: member.displayName }} />
                </td>
                <td className={lineCellClass}>
                  <label htmlFor={selectId} className="sr-only">
                    Role for {member.displayName}
                  </label>
                  <RoleSelect
                    id={selectId}
                    className="min-w-[150px]"
                    subject={`${member.displayName}’s role in ${initiative}`}
                    value={member.role}
                    disabled={isSaving(member.userId)}
                    aria-describedby={replaces === null ? undefined : noteId}
                    stale={stale}
                    options={roleOptions}
                    onSave={async (role) => onRole(member, role)}
                    explain={rosterWriteProblem}
                    panel={{ isOpen: () => isOpen(member) }}
                  />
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
            <tr key={`inherited-${member.userId}`} className={memberRowClass}>
              <td className={cellClass}>
                <PersonChip person={{ name: member.displayName }} />
              </td>
              <td className={lineCellClass}>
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
