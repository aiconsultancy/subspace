import { accessLines, administratorAccess, roleLabels } from "./roster.ts";

import { noteClass, pillClass } from "./styles.ts";

import type { InitiativeIndex } from "./roster.ts";
import type { InitiativeName, PersonRow } from "@/integrations/admin/types.ts";

export interface AccessCellProps {
  readonly person: PersonRow;
  readonly initiatives: readonly InitiativeName[] | InitiativeIndex;
  /** A known administrator: every initiative. */
  readonly admin: boolean;
}

/** What one person reaches: a pill per initiative and where its role is set. */
export function AccessCell({ person, initiatives, admin }: AccessCellProps) {
  const badge = admin ? (
    <span className={pillClass}>
      <b>Administrator</b> · {administratorAccess(person)}
    </span>
  ) : null;

  if (admin && person.isAdminForAllSignIns !== false) return badge;

  const lines = accessLines(person, initiatives);

  const projectCount = person.projectMemberships?.length ?? 0;

  if (lines.length === 0 && projectCount === 0)
    return (
      badge ?? <span className="text-muted-foreground">No access yet</span>
    );

  return (
    <ul
      aria-label={`Access for ${person.displayName}`}
      className="flex flex-col gap-1"
    >
      {badge ? <li>{badge}</li> : null}
      {projectCount > 0 ? (
        <li className={noteClass}>
          {projectCount} direct project {projectCount === 1 ? "role" : "roles"}
        </li>
      ) : null}
      {lines.map((line) => (
        <li
          key={line.initiativeId}
          className="flex flex-wrap items-baseline gap-x-1.5 gap-y-0.5"
        >
          <span className={pillClass}>
            {line.initiativeName} · <b>{roleLabels[line.role]}</b>
          </span>
          <span className={noteClass}>
            {line.from === null ? "set here" : `from ${line.from.name}`}
          </span>
          {line.overridden === null ? null : (
            <span className={noteClass}>
              ({roleLabels[line.overridden]} set here doesn’t apply)
            </span>
          )}
        </li>
      ))}
    </ul>
  );
}
