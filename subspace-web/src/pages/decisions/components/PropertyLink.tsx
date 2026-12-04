import { Link } from "@tanstack/react-router";

import { valueLinkClass } from "@/components/patterns/classes.ts";

import type { ReactNode } from "react";

export interface PropertyLinkProps {
  /** An issue by its key, or a project by its key. */
  readonly to: "issue" | "project";
  readonly id: string;
  readonly children: ReactNode;
}

/** A property's value that links to an issue or a project. */
export function PropertyLink({ to, id, children }: PropertyLinkProps) {
  return to === "issue" ? (
    <Link
      to="/issues/$issueKey"
      params={{ issueKey: id }}
      className={valueLinkClass}
    >
      {children}
    </Link>
  ) : (
    <Link
      to="/projects/$projectKey"
      params={{ projectKey: id }}
      className={valueLinkClass}
    >
      {children}
    </Link>
  );
}
