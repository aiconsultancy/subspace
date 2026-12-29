import { Link } from "@tanstack/react-router";

import { Icon } from "@/components/patterns/Icon.tsx";
import { useProjectDirectory } from "@/integrations/projects/directory.ts";
import { projectLabel } from "@/pages/documents/use-document-home.ts";

import type { DocumentUse } from "@/integrations/documents/types.ts";

interface ProjectUseProps {
  readonly use: DocumentUse;
}

/** A project that links to a document. Without its key, which the API leaves out, it is not a link. */
export function ProjectUse({ use }: ProjectUseProps) {
  const directory = useProjectDirectory();
  const project = directory.data?.find(({ id }) => id === use.target.id);
  const icon = <Icon name="projects" className="mt-0.5 shrink-0" />;

  return project === undefined ? (
    <span className="mt-2 flex items-start gap-2 wrap-anywhere">
      {icon}
      {use.label}
    </span>
  ) : (
    <Link
      to="/projects/$projectKey"
      params={{ projectKey: project.key }}
      className="mt-2 flex items-start gap-2 rounded-sm wrap-anywhere hover:underline focus-visible:outline-2 focus-visible:outline-solid focus-visible:outline-ring"
    >
      {icon}
      {projectLabel(project)}
    </Link>
  );
}
