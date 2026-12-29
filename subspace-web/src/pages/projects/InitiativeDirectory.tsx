import { EmptyState } from "@/components/patterns/EmptyState.tsx";
import { ProblemState } from "@/components/patterns/ProblemState.tsx";
import { RefreshNotice } from "@/components/patterns/RefreshNotice.tsx";
import { Skeleton } from "@/components/patterns/Skeleton.tsx";
import { useInitiativeDirectory } from "@/integrations/initiatives/queries.ts";
import { toApiError } from "@/lib/api/errors.ts";
import { initiativeTree, treeOrder } from "@/pages/admin/roster.ts";
import { InitiativeBranch } from "./components/InitiativeBranch.tsx";
import { ArchivedInitiatives } from "./initiative-settings/ArchivedInitiatives.tsx";
import { NewInitiative } from "./initiative-settings/NewInitiative.tsx";

export function InitiativeDirectory({
  newOwner,
}: {
  readonly newOwner: string | undefined;
}) {
  const directory = useInitiativeDirectory();
  const tree = initiativeTree(directory.data ?? []);

  return (
    <>
      {newOwner === undefined ? null : (
        <NewInitiative
          initiatives={treeOrder(tree)}
          ownerId={newOwner}
          directoryReady={directory.data !== undefined}
        />
      )}
      <RefreshNotice failed={directory.isRefetchError} />
      {directory.data === undefined ? (
        directory.error ? (
          <ProblemState
            error={toApiError(directory.error)}
            what="initiative list"
            onRetry={() => {
              void directory.refetch();
            }}
          />
        ) : (
          <Skeleton variant="rows" count={4} label="Loading initiatives" />
        )
      ) : (
        <>
          {tree.length === 0 ? (
            <EmptyState framed heading="No initiatives yet" />
          ) : (
            <div className="rounded-lg border border-line">
              <InitiativeBranch nodes={tree} />
            </div>
          )}
          <ArchivedInitiatives />
        </>
      )}
    </>
  );
}
