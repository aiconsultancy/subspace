import { Navigate } from "@tanstack/react-router";

import { Skeleton } from "@/components/patterns/Skeleton.tsx";

import { AccessPage } from "./AccessPage.tsx";
import { useRequestedProject } from "./use-project-access-view.ts";

export function ProjectLink({
  initiative,
  project,
}: {
  readonly initiative: string;
  readonly project: string;
}) {
  const { selected, loading } = useRequestedProject(project);

  if (loading)
    return <Skeleton variant="rows" count={4} label="Loading project" />;

  if (selected?.initiativeId === initiative)
    return (
      <Navigate to="/admin/people" search={{ project: selected.id }} replace />
    );

  return <AccessPage />;
}
