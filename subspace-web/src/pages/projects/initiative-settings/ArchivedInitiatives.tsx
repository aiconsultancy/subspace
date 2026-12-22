import { Link } from "@tanstack/react-router";
import { Panel } from "@/components/patterns/Panel.tsx";
import { ProblemState } from "@/components/patterns/ProblemState.tsx";
import { Skeleton } from "@/components/patterns/Skeleton.tsx";
import { useInitiatives } from "@/integrations/initiatives/queries.ts";
import { toApiError } from "@/lib/api/errors.ts";

/** Archive links remain available after an initiative leaves the active tree. */
export function ArchivedInitiatives() {
  const directory = useInitiatives(true, true);
  const archived = directory.data?.filter((item) => item.archived) ?? [];

  return (
    <Panel title="Archived initiatives" headingLevel={2} className="mt-3">
      {directory.data === undefined && directory.error ? (
        <ProblemState
          error={toApiError(directory.error)}
          what="initiative list"
          onRetry={() => {
            void directory.refetch();
          }}
        />
      ) : null}
      {directory.isPending ? (
        <Skeleton count={2} label="Loading archived initiatives" />
      ) : null}
      {directory.data && archived.length === 0 ? (
        <p className="text-sm">No archived initiatives.</p>
      ) : null}
      {archived.length > 0 ? (
        <ul className="space-y-2">
          {archived.map((item) => (
            <li key={item.id} className="text-sm">
              <Link to="/projects" search={{ initiative: item.id }}>
                {[...item.path.map(({ name }) => name), item.name].join(" / ")}
              </Link>
            </li>
          ))}
        </ul>
      ) : null}
    </Panel>
  );
}
