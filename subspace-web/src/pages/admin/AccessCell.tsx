import {
  accessLines,
  administratorAccess,
  roleLabels,
} from "@/integrations/admin/roster.ts";

import { noteClass, pillClass } from "./styles.ts";

import type { InitiativeName } from "@/integrations/admin/roster.ts";
import type { PersonRow } from "@/integrations/admin/types.ts";

export interface AccessCellProps {
  readonly person: PersonRow;
  readonly initiatives: readonly InitiativeName[];
  /** A known administrator: every initiative. */
  readonly admin: boolean;
}

/** What one person reaches: a pill per initiative and where its role is set. */
export function AccessCell({ person, initiatives, admin }: AccessCellProps) {
  if (admin)
    return (
      <span className={pillClass}>
        <b>Administrator</b> · {administratorAccess}
      </span>
    );

  const lines = accessLines(person, initiatives);

  if (lines.length === 0)
    return <span className="text-muted-foreground">No access yet</span>;

  return (
    <ul
      aria-label={`Access for ${person.displayName}`}
      className="flex flex-col gap-1"
    >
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
