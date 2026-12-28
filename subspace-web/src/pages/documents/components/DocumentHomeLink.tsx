import { Link } from "@tanstack/react-router";

import { valueLinkClass } from "@/components/patterns/classes.ts";
import { useDocumentHome } from "@/pages/documents/use-document-home.ts";

import type { DocumentHome } from "@/integrations/documents/types.ts";

interface DocumentHomeLinkProps {
  readonly home: DocumentHome;
}

/** A document's home, as a link when the person can open it. */
export function DocumentHomeLink({ home }: DocumentHomeLinkProps) {
  const { project, label } = useDocumentHome(home);

  if (home?.kind === "initiative")
    return (
      <Link
        to="/projects"
        search={{ initiative: home.id }}
        className={valueLinkClass}
      >
        {label}
      </Link>
    );

  if (project !== undefined)
    return (
      <Link
        to="/projects/$projectKey"
        params={{ projectKey: project.key }}
        className={valueLinkClass}
      >
        {label}
      </Link>
    );

  return label ?? "None";
}
