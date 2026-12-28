import { EmptyState } from "@/components/patterns/EmptyState.tsx";
import { ProblemState } from "@/components/patterns/ProblemState.tsx";
import { Skeleton } from "@/components/patterns/Skeleton.tsx";
import {
  useMemberSaving,
  useRosterReset,
} from "@/integrations/admin/mutations.ts";

import { AccessMembers } from "./AccessMembers.tsx";

import type { AccessPageState } from "./use-access-page.ts";
import type { AdminInitiative } from "@/integrations/admin/types.ts";

export interface AccessPanelBodyProps {
  readonly page: AccessPageState;
  readonly initiative: AdminInitiative;
}

/** The selected initiative's members, or why they can't be shown. */
export function AccessPanelBody({ page, initiative }: AccessPanelBodyProps) {
  const resetRoster = useRosterReset();
  const isSaving = useMemberSaving();
  const { rosters } = page;
  const { rows, roster, ancestors } = rosters;

  if (rows === null && rosters.error !== null)
    return (
      <ProblemState
        error={rosters.error}
        what="initiative"
        level={3}
        onRetry={() => {
          for (const item of rosters.chain) resetRoster(item.id);
        }}
      />
    );

  if (rows === null || roster === null)
    return <Skeleton variant="rows" count={3} label="Loading members" />;

  if (rows.owners.length + rows.members.length + rows.inherited.length === 0)
    return (
      <EmptyState heading="No members yet" level={3}>
        Only the owner and administrators can see this initiative. Add people to
        give them access.
      </EmptyState>
    );

  const target = { initiative, roster, ancestors };

  return (
    <AccessMembers
      key={initiative.id}
      rows={rows}
      readKey={rosters.readKey}
      isSaving={(userId) => isSaving(initiative.id, userId)}
      stale={rosters.stale}
      nameOf={page.nameOf}
      initiative={initiative.name}
      onRole={async (member, role) =>
        page.write(target, member.userId, member.displayName, role)
      }
      onRemove={(member) => {
        void page.remove(target, member.userId, member.displayName);
      }}
      onSetHere={page.handleGive}
      isOpen={(member) => page.isOpen(member.userId)}
    />
  );
}
