import { Avatar } from "./Avatar.tsx";

import type { ReactNode } from "react";

export interface ChipPerson {
  readonly name: string;
  readonly kind?: "human" | "agent";
  readonly agentRank?: string | undefined;
  /** No longer a member: shown with "(former member)". */
  readonly former?: boolean;
}

export interface PersonChipProps {
  /** Null shows the empty avatar and `emptyLabel`. */
  readonly person: ChipPerson | null;
  /** Text for nobody (default "Unassigned"; for example "Nobody yet"). */
  readonly emptyLabel?: string;
  /** Small lines under the name, such as a role or a date. */
  readonly details?: ReactNode;
  /** Shows a long name whole, on several lines, instead of cutting it short. */
  readonly wrap?: boolean;
}

/**
 * A person's avatar and name in a row. Agents show their rank when known,
 * former members "(former member)".
 */
export function PersonChip({
  person,
  emptyLabel = "Unassigned",
  details,
  wrap = false,
}: PersonChipProps) {
  return (
    <span className="inline-flex min-w-0 items-start gap-2">
      <Avatar
        name={person?.name ?? null}
        kind={person?.kind}
        size="sm"
        decorative
      />
      <span className="flex min-w-0 flex-col">
        <span className={wrap ? "wrap-anywhere" : "truncate"}>
          {person ? person.name : emptyLabel}
          {person?.kind === "agent" ? (
            <span className="text-xs text-muted-foreground">
              {" "}
              {person.agentRank ?? "agent"}
            </span>
          ) : null}
          {person?.former === true ? (
            <span className="text-xs text-muted-foreground">
              {" "}
              (former member)
            </span>
          ) : null}
        </span>
        {details === undefined ? null : (
          <span className="text-xs text-muted-foreground">{details}</span>
        )}
      </span>
    </span>
  );
}
