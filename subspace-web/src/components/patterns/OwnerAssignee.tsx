import { Avatar } from "./Avatar.tsx";

import type { ChipPerson } from "./PersonChip.tsx";

export interface OwnerAssigneeProps {
  readonly owner: ChipPerson | null;
  readonly assignee: ChipPerson | null;
}

function assigneeLabel(assignee: ChipPerson | null) {
  if (!assignee) return "Assignee: Unassigned";

  if (assignee.kind === "agent") return `Assignee: ${assignee.name} (agent)`;

  if (assignee.kind === "human") return `Assignee: ${assignee.name} (human)`;

  return `Assignee: ${assignee.name}`;
}

const shield = (
  <svg width="11" height="11" viewBox="0 0 24 24">
    <path
      d="M12 2l8 3v6c0 5.5-3.6 9-8 11-4.4-2-8-5.5-8-11V5z"
      className="fill-primary stroke-background"
      strokeWidth={2.5}
    />
  </svg>
);

/**
 * The owner-and-assignee lane of an issue row: the owner's avatar with a
 * shield badge, then the assignee's (round for agents, dashed when nobody).
 */
export function OwnerAssignee({ owner, assignee }: OwnerAssigneeProps) {
  return (
    <span className="inline-flex items-center gap-1.5">
      <Avatar
        name={owner?.name ?? null}
        kind={owner?.kind}
        size="sm"
        label={owner ? `Owner: ${owner.name}` : "No owner"}
        badge={shield}
      />
      <Avatar
        name={assignee?.name ?? null}
        kind={assignee?.kind}
        size="sm"
        label={assigneeLabel(assignee)}
      />
    </span>
  );
}
