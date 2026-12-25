import { Navigate, getRouteApi, useLocation } from "@tanstack/react-router";

import { ProblemState } from "@/components/patterns/ProblemState.tsx";
import { Skeleton } from "@/components/patterns/Skeleton.tsx";
import { useInitiatives } from "@/integrations/initiatives/queries.ts";
import { toApiError } from "@/lib/api/errors.ts";
import { readString } from "@/lib/search-params.ts";
import { NotFoundPage } from "@/pages/not-found/NotFoundPage.tsx";

const route = getRouteApi("/_shell/admin/$");

/** Keep shared settings URLs under the administration guard. */
export function AdminSettingsPage() {
  const { _splat: path } = route.useParams();

  const selected = useLocation({
    select: ({ search }) => readString(search.initiative),
  });

  const list = useInitiatives({
    enabled: path === "initiatives" && selected === undefined,
  });

  if (path === "document-types")
    return <Navigate to="/projects" hash="document-types" replace />;

  if (path !== "initiatives") return <NotFoundPage />;

  if (!selected && list.isPending)
    return <Skeleton variant="rows" count={4} label="Loading initiatives" />;

  if (!selected && list.error && !list.data)
    return (
      <ProblemState
        error={toApiError(list.error)}
        what="initiative list"
        onRetry={() => {
          void list.refetch();
        }}
      />
    );

  const initiative = selected ?? list.data?.[0]?.id;

  if (!initiative) return <Navigate to="/projects" replace />;

  return (
    <Navigate
      to="/projects"
      search={{ initiative }}
      hash="initiative-settings"
      replace
    />
  );
}
