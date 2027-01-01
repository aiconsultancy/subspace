import { RefText } from "@/components/content/index.ts";
import { Avatar } from "@/components/patterns/Avatar.tsx";
import { DateText } from "@/components/patterns/DateText.tsx";
import { textLinkClass } from "@/components/patterns/classes.ts";

import { DecisionText } from "./DecisionText.tsx";

import type { ActivityLine } from "@/pages/issues/activity.ts";

export interface ActivityListProps {
  readonly lines: readonly ActivityLine[];
  /** Older entries exist than the ones read. */
  readonly more: boolean;
}

/** One line per change, oldest first: who, what, when. */
export function ActivityList({ lines, more }: ActivityListProps) {
  if (lines.length === 0) return null;

  return (
    <div className="flex flex-col gap-1">
      <ol className="flex flex-col">
        {lines.map((line) => (
          <li
            key={line.id}
            className="flex items-center gap-2 border-b border-line py-2 text-[13px]"
          >
            <Avatar
              name={line.actorName}
              kind={line.agent ? "agent" : "human"}
              size="sm"
              decorative
            />
            <span className="min-w-0 flex-1">
              <strong className="font-semibold">{line.actorName}</strong>{" "}
              {line.decision === null ? (
                <RefText text={line.text} />
              ) : (
                <DecisionText decision={line.decision} text={line.text} />
              )}
              {line.pullRequest === null ? null : (
                <>
                  {" "}
                  <a
                    href={line.pullRequest.url}
                    aria-label={line.pullRequest.label}
                    target="_blank"
                    rel="noopener noreferrer"
                    className={textLinkClass}
                  >
                    pull request
                  </a>
                </>
              )}
            </span>
            <span className="shrink-0 text-xs text-muted-foreground">
              <DateText value={line.at} />
            </span>
          </li>
        ))}
      </ol>
      {more ? (
        <p className="text-xs text-muted-foreground">
          Showing the latest changes.
        </p>
      ) : null}
    </div>
  );
}
