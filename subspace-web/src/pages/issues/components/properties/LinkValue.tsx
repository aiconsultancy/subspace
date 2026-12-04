import { Link } from "@tanstack/react-router";

import type { IssueDetail } from "@/integrations/issues/types.ts";
import type { Project } from "@/integrations/projects/types.ts";

export interface LinkValueProps {
  readonly row: "project" | "parent";
  readonly issue: IssueDetail;
  readonly project: Project | undefined;
}

const linkClass =
  "rounded-sm text-primary hover:underline focus-visible:outline-2 focus-visible:outline-solid focus-visible:outline-ring";

/** The project, or the parent tracker, as a link. */
export function LinkValue({ row, issue, project }: LinkValueProps) {
  if (row === "project")
    return (
      <Link
        to="/projects/$projectKey"
        params={{ projectKey: issue.projectKey }}
        className={linkClass}
      >
        {project ? `${issue.projectKey} · ${project.name}` : issue.projectKey}
      </Link>
    );

  const { parent } = issue;

  if (parent === null) return "—";

  return (
    <Link
      to="/issues/$issueKey"
      params={{ issueKey: parent.identifier }}
      title={parent.title}
      className={linkClass}
    >
      {parent.identifier}
    </Link>
  );
}
