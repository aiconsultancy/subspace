import { EmptyState } from "@/components/patterns/EmptyState.tsx";
import { ProblemState } from "@/components/patterns/ProblemState.tsx";
import { Skeleton } from "@/components/patterns/Skeleton.tsx";
import { useInitiatives } from "@/integrations/initiatives/queries.ts";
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
  const directory = useInitiatives({ fresh: true });
  const tree = initiativeTree(directory.data ?? []);

  if (directory.error)
    return (
      <ProblemState
        error={toApiError(directory.error)}
        what="initiative list"
        onRetry={() => {
          void directory.refetch();
        }}
      />
    );

  if (directory.data === undefined)
    return <Skeleton variant="rows" count={4} label="Loading initiatives" />;

  return (
    <>
      {newOwner === undefined ? null : (
        <NewInitiative initiatives={treeOrder(tree)} ownerId={newOwner} />
      )}
      {tree.length === 0 ? (
        <EmptyState framed heading="No initiatives yet" />
      ) : (
        <div className="rounded-lg border border-line">
          <InitiativeBranch nodes={tree} />
        </div>
      )}
      <ArchivedInitiatives />
    </>
  );
}
