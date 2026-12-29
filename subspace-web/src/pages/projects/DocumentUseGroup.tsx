import { IssueUse } from "./IssueUse.tsx";
import { ProjectUse } from "./ProjectUse.tsx";

import type { DocumentUse } from "@/integrations/documents/types.ts";

interface DocumentUseGroupProps {
  readonly name: "Issues" | "Projects";
  readonly uses: readonly DocumentUse[];
}

/** The projects, or the issues, that link to a document. */
export function DocumentUseGroup({ name, uses }: DocumentUseGroupProps) {
  if (uses.length === 0) return null;

  return (
    <div>
      <h4 className="text-xs font-semibold text-muted-foreground">{name}</h4>
      <ul aria-label={name} className="text-[13px]">
        {uses.map((use) => (
          <li key={use.target.id}>
            {use.target.kind === "project" ? (
              <ProjectUse use={use} />
            ) : (
              <IssueUse use={use} />
            )}
            {use.archived ? (
              <span className="ml-6 text-xs text-muted-foreground">
                Archived
              </span>
            ) : null}
          </li>
        ))}
      </ul>
    </div>
  );
}
